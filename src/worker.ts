import { defineWorker, Platform } from '@ericminassian/platform';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Socket } from 'effect/socket';
import app from '../plat.config.ts';
import { FeedStore } from './feeds.ts';
import { Sources } from './ingest/index.ts';
import { Refresher } from './refresh.ts';
import { refreshShips } from './ships.ts';

/** The refresh pipeline and the feed store on the real platform; tests build them on `Platform.layerMemory()`. */
export const WorkerLive = Refresher.layer.pipe(
  Layer.provide(Sources.layer),
  Layer.provideMerge(FeedStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(Platform.layer, FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal),
  ),
);

// `tick` (every minute) queues a refresh per due feed; each `refresh` message
// reads one source. `ships` listens to aisstream.io for a while and publishes
// what it heard. Each records its own failures, so a run only fails (and
// retries) on a defect.
export default defineWorker({
  app,
  layer: WorkerLive,

  crons: {
    tick: () => Effect.flatMap(Refresher, (refresher) => refresher.tick),
    ships: () => refreshShips,
  },

  queues: {
    refresh: (message) => Effect.flatMap(Refresher, (refresher) => refresher.refresh(message.body.feed)),
  },
});
