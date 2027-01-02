import type { ActorDefaultRunOptionsUpdate } from '@/lib/api';

/** The config panel's form fields, as the inputs hold them. */
export interface RunOptionsForm {
  image: string;
  build: string;
  timeoutSecs: number | '';
  memoryMbytes: number | '';
  envVars: { key: string; value: string }[];
}

/**
 * The `defaultRunOptions` a config-panel save sends (PUT /v2/acts/:id).
 *
 * The image is sent only when the operator changed it. After a `crc push`
 * the stored options also hold the image's pin (imageDigest / imageId), which
 * the API never returns, so a save that sent the unchanged image back would
 * replace the options without it and runs would pull the tag again (#170).
 * An options object without `image` keeps the stored image and its pin (the
 * API's runOptionsWriteSql); one with a new image replaces both, unpinned;
 * a cleared field sends `image: null`, which clears the image.
 *
 * `storedImage` is the image the actor has now (`actor.defaultRunOptions.image`).
 * Empty fields are left out, as before.
 */
export function configRunOptions(
  form: RunOptionsForm,
  storedImage: string | undefined
): ActorDefaultRunOptionsUpdate {
  const env: Record<string, string> = {};
  for (const { key, value } of form.envVars) {
    if (key.trim()) env[key.trim()] = value;
  }
  const options: ActorDefaultRunOptionsUpdate = {
    build: form.build || undefined,
    timeoutSecs: form.timeoutSecs === '' ? undefined : Number(form.timeoutSecs),
    memoryMbytes: form.memoryMbytes === '' ? undefined : Number(form.memoryMbytes),
    envVars: Object.keys(env).length ? env : undefined,
  };
  if (form.image !== (storedImage ?? '')) options.image = form.image || null;
  return options;
}
