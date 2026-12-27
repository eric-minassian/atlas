import { Platform, toFetchHandler } from '@ericminassian/platform';
import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import app from '../plat.config.ts';
import { HttpLive } from './http.ts';

// The web server: `plat` runs this behind the platform's wrapper, which adds
// request telemetry and traces. `app` gives it the payload schemas, which
// encode what the server sends.
export default toFetchHandler(HttpLive.pipe(Layer.provide([Platform.layer, FetchHttpClient.layer])), { app });
