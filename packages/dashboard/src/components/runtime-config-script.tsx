import { connection } from 'next/server';
import { getRuntimeConfig, runtimeConfigScript } from '@/lib/runtime-config';

/**
 * Writes the runtime settings (lib/runtime-config.ts) into the page. A
 * server component: `connection()` opts the render out of build-time
 * prerendering, so the environment is read per request and a published image
 * needs no rebuild to point at a different API.
 */
export async function RuntimeConfigScript() {
  await connection();
  return (
    <script
      id="crawlee-cloud-runtime-config"
      dangerouslySetInnerHTML={{ __html: runtimeConfigScript(getRuntimeConfig()) }}
    />
  );
}
