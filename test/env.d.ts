// Types for `env` from "cloudflare:workers" inside tests: the Worker's Env plus the test-only binding.
import type { D1Migration } from 'cloudflare:test';
import type { Env as WorkerEnv } from '../src/worker/lib/env';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
