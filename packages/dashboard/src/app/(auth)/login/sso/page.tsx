'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, ShieldAlert } from 'lucide-react';
import { prefixPath } from '@/lib/path-prefix';
import { exchangeSsoCode, parseSsoFragment, ssoErrorMessage, storeSession } from '@/lib/sign-in';

/**
 * Where the API's OIDC callback sends the browser: `#code=…` is exchanged
 * for a session, `#error=…` is shown. See src/lib/sign-in.ts.
 */
export default function SsoCallbackPage() {
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    // Once: the code is single-use (React runs effects twice in dev).
    if (started.current) return;
    started.current = true;
    const result = parseSsoFragment(window.location.hash);
    // Drop the fragment from the address bar and history.
    window.history.replaceState(null, '', window.location.pathname);
    if (!result) {
      window.location.replace(prefixPath('/login'));
      return;
    }
    void (async () => {
      try {
        if ('error' in result) throw new Error(ssoErrorMessage(result.error));
        const { token, user } = await exchangeSsoCode(result.code);
        storeSession(token, user);
        window.location.replace(prefixPath('/'));
      } catch (err) {
        setError(err instanceof Error ? err.message : ssoErrorMessage('code_invalid'));
      }
    })();
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-sm space-y-6">
        <p className="eyebrow">AUTH · SINGLE SIGN-ON</p>
        {error ? (
          <>
            <div
              role="alert"
              className="flex items-start gap-2 p-3 border border-fail/40 bg-fail/5 rounded-sm"
            >
              <ShieldAlert className="h-3.5 w-3.5 text-fail mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="font-mono text-[10px] tracking-widest text-fail uppercase">
                  AUTH · FAILED
                </p>
                <p className="text-[12px] text-foreground mt-0.5 break-words">{error}</p>
              </div>
            </div>
            <a
              href={prefixPath('/login')}
              className="w-full h-10 inline-flex items-center justify-center text-[12px] font-mono uppercase tracking-wider border border-border hover:bg-surface-2 rounded-sm transition-colors"
            >
              back to sign in
            </a>
          </>
        ) : (
          <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Signing you in…
          </p>
        )}
      </div>
    </div>
  );
}
