import { Metrics, Secrets } from '@ericminassian/platform';
import { Clock, Deferred, Duration, Effect, Option, Redacted, Result } from 'effect';
import { feeds } from './catalog.ts';
import { FeedStore } from './feeds.ts';
import {
  mergeShips,
  mergeStatic,
  OPEN_TIMEOUT,
  type Position,
  readDigitraffic,
  STATIONARY_TTL_S,
  type Static,
  streamAisstream,
} from './ingest/ships.ts';
import { IngestError } from './ingest/source.ts';

/**
 * How long each run listens to aisstream.io. It relays about 65 position
 * reports a second for the whole world, so one listen hears about 3,000
 * vessels; the merge keeps vessels under way for half an hour and moored ones
 * for three hours, so the snapshot builds up over runs. aisstream.io allows 3
 * connections per key, shared by every stage, and a run holds one only this
 * long (after connecting).
 */
export const LISTEN = Duration.seconds(45);
/** Each Digitraffic poll reaches back this far before the previous run's, so nothing falls between. */
const POLL_OVERLAP_MS = 30_000;

/** What one run heard from either source: the latest position per vessel, and static data merged per vessel. */
class Heard {
  readonly positions = new Map<number, Position>();
  readonly statics = new Map<number, Static>();
  reports = 0;

  add(positions: Iterable<Position>, statics: Iterable<Static>): void {
    for (const p of positions) {
      const known = this.positions.get(p.mmsi);
      if (!known || known.time <= p.time) this.positions.set(p.mmsi, p);
      this.reports++;
    }
    for (const s of statics) this.statics.set(s.mmsi, mergeStatic(this.statics.get(s.mmsi), s));
  }
}

/**
 * One aisstream.io connection, heard into `heard` for `LISTEN` from its first
 * message: opening it can take most of `OPEN_TIMEOUT`. Answers why the
 * connection ended early, if it did; fails when it can't connect, the key is
 * refused, or nothing arrives in time.
 */
const listenAisstream = Effect.fnUntraced(function* (key: string, heard: Heard) {
  let messages = 0;
  const first = yield* Deferred.make<void>();
  const stream = streamAisstream(key, (batch) =>
    Effect.suspend(() => {
      messages += batch.messages;
      heard.add(batch.positions.values(), batch.statics.values());
      return Effect.asVoid(Deferred.succeed(first, undefined));
    }),
  ).pipe(Effect.map(({ ended }) => Option.some(ended)));
  const listened = Deferred.await(first).pipe(
    Effect.andThen(Effect.sleep(LISTEN)),
    Effect.as(Option.none<string>()),
  );
  const result = yield* Effect.raceFirst(stream, listened).pipe(
    Effect.timeoutOption(Duration.sum(OPEN_TIMEOUT, LISTEN)),
  );
  if (messages === 0) return yield* new IngestError({ message: 'aisstream.io sent nothing' });
  return Option.flatten(result);
});

/**
 * The `ships` cron: listens to aisstream.io for `LISTEN` while polling
 * Digitraffic (the Baltic), then merges what it heard into the published
 * snapshot. A source that fails is logged and left out; when nothing was
 * heard from either, the feed records the failure and keeps its snapshot.
 * Without an aisstream.io key, ships come from Digitraffic only.
 */
export const refreshShips = Effect.gen(function* () {
  const store = yield* FeedStore;
  const metrics = yield* Metrics;
  const key = yield* (yield* Secrets).getOptional('AISSTREAM_KEY');
  const previous = yield* store.read('ships');
  yield* store.begin('ships', feeds.ships.intervalSeconds);
  const started = yield* Clock.currentTimeMillis;

  // The previous run polled as it started, about a listen before it published.
  const since = Option.getOrUndefined(
    Option.filter(
      Option.map(previous, (s) => s.fetchedAt - Duration.toMillis(LISTEN) - POLL_OVERLAP_MS),
      (at) => started - at < STATIONARY_TTL_S * 1000,
    ),
  );
  const heard = new Heard();
  const [aisstream, digitraffic] = yield* Effect.all(
    [
      Option.match(key, {
        onNone: () => Effect.succeedNone,
        onSome: (k) => listenAisstream(Redacted.value(k), heard),
      }).pipe(Effect.withSpan('ships.aisstream'), Effect.result),
      readDigitraffic(started, since).pipe(
        Effect.map(({ positions, statics }) => heard.add(positions, statics)),
        Effect.withSpan('ships.digitraffic'),
        Effect.result,
      ),
    ],
    { concurrency: 2 },
  );

  const failures: Array<{ readonly source: string; readonly error: string }> = [];
  if (Result.isFailure(aisstream))
    failures.push({ source: 'aisstream.io', error: aisstream.failure.message });
  if (Result.isFailure(digitraffic))
    failures.push({ source: 'digitraffic', error: digitraffic.failure.message });
  for (const { source, error } of failures) {
    yield* metrics.count('refresh.ships.error');
    yield* Effect.logWarning('ships source failed').pipe(Effect.annotateLogs({ source, error }));
  }
  if (Result.isSuccess(aisstream) && Option.isSome(aisstream.success))
    yield* Effect.logWarning('aisstream.io connection ended early').pipe(
      Effect.annotateLogs({ ended: aisstream.success.value }),
    );
  const ms = (yield* Clock.currentTimeMillis) - started;
  if (Result.isFailure(digitraffic) && (Option.isNone(key) || Result.isFailure(aisstream))) {
    yield* store.failed('ships', failures.map((f) => `${f.source}: ${f.error}`).join('; '));
    return;
  }

  const data = mergeShips(
    Option.getOrUndefined(yield* store.payload('ships')),
    heard.positions.values(),
    heard.statics.values(),
    (yield* Clock.currentTimeMillis) / 1000,
  );
  const { version, bytes } = yield* store.publish('ships', data, data.mmsi.length, {});
  yield* metrics.count('refresh.ships.ok');
  yield* metrics.value('feed.ships.count', data.mmsi.length);
  yield* metrics.value('feed.ships.bytes', bytes, 'bytes');
  yield* metrics.value('ships.reports', heard.reports);
  yield* Effect.logInfo('snapshot published').pipe(
    Effect.annotateLogs({
      feed: 'ships',
      version,
      count: data.mmsi.length,
      reports: heard.reports,
      bytes,
      ms,
    }),
  );
}).pipe(Effect.withSpan('ships.refresh'));
