import { assertCronAuth, cronErrorResponse } from '@/lib/cron/guard';
import { refreshesSite } from '@/lib/cron/refresh';
import { defersToLaterFiring, resolveUpcomingWeek, WEEKEND_GUIDE_FIRINGS } from '@/lib/cron/upcoming';
import { supabaseServer } from '@/lib/supabase-server';
import { COHORT, LEAGUE } from '@/lib/config/league';
import { claimJobRun, completeJobRun, failJobRun } from '@/lib/cron/job-run';
import { buildWeekContexts, selectionDiscriminates } from '@/lib/preview/games';
import { seasonIdFor } from '@/lib/scoring/week';
import {
  GAMES_PER_GUIDE,
  takesForGame,
  toWriterInput,
  writeGuide,
  guideToMarkdown,
  type CohortEntry,
  type TakeResult,
} from '@/lib/preview/guide';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const FORBIDDEN_NAMES = [...COHORT.map((m) => m.displayName), ...COHORT.map((m) => m.lab)];

/**
 * Every take must be back this long after the job starts, and the article written by
 * `WRITER_DEADLINE_MS`. Vercel kills the function at `maxDuration` (300s) with no
 * chance to flush, so the limit has to be enforced on our side of that line.
 *
 * Why a deadline rather than waiting: weeks 11 and 12 of 2026 published no guide.
 * Since draft day every call may reason for 14,000 tokens, which at ~20 tok/s is
 * minutes for one take, and the old loop waited for all eight on each game in turn.
 * Week 11 was killed mid-run; week 12 stopped itself at 2 of 4 games and asked to be
 * "re-invoked to continue" — but each week has one firing, so nothing ever did.
 *
 * Every take now runs at once, so one slow model costs its own takes and not the
 * article. Takes are commentary, not league decisions, so this is the one model call
 * in the project with a deadline; it is disclosed on /methodology. Weeks 8–10 wrote
 * their article in 27–37s, so 90s leaves the writer room for a retry.
 */
const TAKES_DEADLINE_MS = 195_000;
const WRITER_DEADLINE_MS = 285_000;

/** Every stored take for these games, shaped for the writer. */
async function loadTakes(
  db: ReturnType<typeof supabaseServer>,
  seasonId: string,
  week: number,
  gameKeys: string[],
): Promise<TakeResult[]> {
  const { data, error } = await db
    .from('game_takes')
    .select('game_key, model_id, novice_point, expert_point, player_to_watch, swing_factor, confidence, valid, models(display_name)')
    .eq('season_id', seasonId)
    .eq('week', week)
    .in('game_key', gameKeys);
  if (error) throw new Error(`game_takes read: ${error.message}`);

  return (data ?? [])
    .filter((row) => row.valid)
    .map((row) => {
      const model = row.models as unknown as { display_name: string } | null;
      return {
        modelKey: '',
        modelId: row.model_id as string | null,
        displayName: model?.display_name ?? 'unknown',
        openrouterId: '',
        gameKey: row.game_key as string,
        take: {
          novice_point: (row.novice_point as string) ?? '',
          expert_point: (row.expert_point as string) ?? '',
          player_to_watch: (row.player_to_watch as string) ?? '',
          swing_factor: (row.swing_factor as string) ?? '',
          confidence: row.confidence === null ? 0 : Number(row.confidence),
        },
        raw: null,
        valid: true,
        contextHash: '',
        citedFields: [],
        unsupportedClaims: [],
        costUsd: 0,
      };
    });
}

/**
 * Thursday — "how to survive this weekend".
 *
 * Eight competitors each give one grounded take on the week's four most interesting
 * games; the non-competing beat writer assembles them. Roughly 33 model calls, so it
 * claims a `job_runs` row BEFORE the first call — a duplicate cron delivery must not
 * spend a second time.
 *
 * The guide publishes itself the moment it is written. It used to wait for a human,
 * and in week 2 that gate cost the article its point: written Thursday afternoon,
 * still unreleased on Friday, leading with a Thursday-night game already played. A
 * preview is only worth anything before kickoff, and nobody can be relied on to be
 * awake for that every week. `publish.ts --guide --retract` still pulls one.
 */
async function handle(request: Request) {
  try {
    assertCronAuth(request);

    const db = supabaseServer();
    const season = Number(process.env.SEASON_YEAR ?? LEAGUE.season);
    const startedAt = Date.now();
    const seasonId = await seasonIdFor(db, season);

    // The week that has NOT been played yet — and only if it is genuinely this
    // weekend. "The next unplayed week" answers "week 1" every day from the day the
    // schedule is ingested, so without the lead-time guard this job would spend
    // thirty-three model calls every Thursday of August on an article headlined "this
    // weekend" about games five weeks out, priced on projections that will have moved.
    const upcoming = await resolveUpcomingWeek(db, season);
    if (!upcoming.ok) {
      return Response.json({ ok: true, skipped: upcoming.reason, season });
    }
    const week = upcoming.week;

    // Two cron entries, same as `lineups`: most weeks open on Thursday night and the
    // Thursday run is the right one, but weeks 1 and 12 of 2026 open on a WEDNESDAY, and
    // for those the Thursday entry lands the following week.
    const later = defersToLaterFiring(new Date(), upcoming.firstKickoff, WEEKEND_GUIDE_FIRINGS);
    if (later) {
      return Response.json({
        ok: true,
        skipped: `a later firing still clears kickoff — leaving week ${week} to it`,
        season,
        week,
      });
    }

    // Resumable: every take is keyed (season, week, game_key, model_id), so a second
    // pass skips what already landed. See the note on ClaimInput.resumable.
    const claim = await claimJobRun(db, { job: 'weekend-guide', seasonId, week, resumable: true });
    if (!claim.claimed) {
      return Response.json({ ok: true, skipped: claim.reason, season, week });
    }

    try {
      // NOTE: weekly projections are ingested by the DAILY ingest job, not here. Six
      // sequential Sleeper fetches inside this route would eat a large share of the
      // 300s ceiling that the model calls need.
      const contexts = await buildWeekContexts(db, season, week, seasonId);
      if (contexts.length === 0) {
        await completeJobRun(db, { runId: claim.runId!, detail: 'no fixtures with projections' });
        return Response.json({ ok: true, skipped: 'no fixtures with projections', season, week });
      }

      const chosen = contexts.slice(0, GAMES_PER_GUIDE);
      const gate = selectionDiscriminates(contexts, GAMES_PER_GUIDE);

      const { data: modelRows } = await db.from('models').select('id, key');
      const idOf = new Map((modelRows ?? []).map((m) => [m.key as string, m.id as string]));
      const cohort: CohortEntry[] = COHORT.map((m) => ({
        key: m.key,
        displayName: m.displayName,
        openrouterId: m.openrouterId,
        modelId: idOf.get(m.key) ?? null,
      }));

      // Which takes did an earlier invocation already store?
      const { data: existing } = await db
        .from('game_takes')
        .select('game_key, model_id')
        .eq('season_id', seasonId)
        .eq('week', week);

      // Resume per take, not per game: anything an earlier invocation stored is kept,
      // and only the missing (game, model) pairs are asked again.
      const stored = new Set((existing ?? []).map((row) => `${row.game_key}|${row.model_id}`));
      const deadline = startedAt + TAKES_DEADLINE_MS;

      let cost = 0;
      // Counts calls MADE by this invocation, not takes stored — a resumed run that
      // made one call must not report thirty-three.
      let takeCalls = 0;
      let timedOut = 0;

      await Promise.all(
        chosen.map(async (context) => {
          const missing = cohort.filter((m) => !stored.has(`${context.fixture.gameKey}|${m.modelId}`));
          if (missing.length === 0) return;

          const takes = await takesForGame(context, week, missing, FORBIDDEN_NAMES, deadline);
          for (const t of takes) {
            cost += t.costUsd;
            if (t.raw?.startsWith('[timed out]')) timedOut++;
          }

          const { error: takeError } = await db.from('game_takes').upsert(
            takes.map((t) => ({
              season_id: seasonId,
              week,
              game_key: t.gameKey,
              model_id: t.modelId,
              novice_point: t.take?.novice_point ?? null,
              expert_point: t.take?.expert_point ?? null,
              player_to_watch: t.take?.player_to_watch ?? null,
              swing_factor: t.take?.swing_factor ?? null,
              confidence: t.take?.confidence ?? null,
              cited_fields: t.citedFields,
              unsupported_claims: t.unsupportedClaims,
              raw_response: t.raw,
              valid: t.valid,
              context_hash: t.contextHash,
              cost_usd: t.costUsd,
            })),
            { onConflict: 'season_id,week,game_key,model_id' },
          );
          if (takeError) throw new Error(`game_takes: ${takeError.message}`);
          takeCalls += takes.length;
        }),
      );

      // Read every take back, so an assembly that follows a resumed run sees the
      // takes stored by earlier invocations too.
      const all = await loadTakes(db, seasonId, week, chosen.map((c) => c.fixture.gameKey));
      const written = await writeGuide(toWriterInput(week, chosen, all), startedAt + WRITER_DEADLINE_MS);
      cost += written.costUsd;
      // Calls MADE this invocation, not takes stored — a fully resumed run makes one.
      const callsMade = takeCalls + 1;

      if (!written.guide) {
        await failJobRun(db, {
          runId: claim.runId!,
          modelCalls: callsMade,
          costUsd: cost,
          detail: 'beat writer returned no usable article',
        });
        return Response.json({ ok: false, error: 'writer failed', season, week }, { status: 502 });
      }

      const { error } = await db.from('weekend_guides').upsert(
        {
          season_id: seasonId,
          week,
          headline: written.guide.headline,
          standfirst: written.guide.standfirst,
          column_md: guideToMarkdown(written.guide),
          sections: written.guide.games,
          game_keys: chosen.map((c) => c.fixture.gameKey),
          facts_packet: written.factsPacket as unknown as Record<string, unknown>,
          facts_packet_hash: written.factsPacketHash,
          model_calls: callsMade,
          cost_usd: cost,
          published: true,
        },
        { onConflict: 'season_id,week' },
      );
      if (error) throw new Error(`weekend_guides: ${error.message}`);

      await completeJobRun(db, {
        runId: claim.runId!,
        modelCalls: callsMade,
        costUsd: cost,
        detail: [
          gate.ok ? gate.reason : `SELECTION ARBITRARY — ${gate.reason}`,
          ...(timedOut > 0 ? [`${timedOut} take(s) timed out`] : []),
        ].join('; '),
      });

      return Response.json({
        ok: true,
        season,
        week,
        games: chosen.map((c) => c.fixture.gameKey),
        takes: all.filter((t) => t.take).length,
        of: all.length,
        headline: written.guide.headline,
        selectionOk: gate.ok,
        timedOut,
        costUsd: Number(cost.toFixed(4)),
        published: true,
      });
    } catch (err) {
      await failJobRun(db, {
        runId: claim.runId!,
        detail: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  } catch (err) {
    return cronErrorResponse(err);
  }
}

export const GET = refreshesSite(handle);
