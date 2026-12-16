import { useEffect, useState } from "react";
import { Wordmark } from "./Wordmark";
import { api } from "./api";

export function Login({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [canRegister, setCanRegister] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ registration: boolean }>("/api/auth/status")
      .then((s) => {
        setCanRegister(s.registration);
        if (s.registration) setMode((m) => m);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="login">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          setError(null);
          try {
            await api(`/api/auth/${mode}`, { body: { email: f.get("email"), password: f.get("password") } });
            onDone();
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand big">
          <img src="/favicon.svg" alt="" width={40} height={40} />
          <h1>
            <Wordmark />
          </h1>
        </div>
        <p className="muted">Feeds, newsletters, web pages, podcasts and files, deduplicated and searchable in one place.</p>
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} minLength={mode === "register" ? 8 : undefined} required />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {mode === "login" ? "Sign in" : "Create account"}
        </button>
        {canRegister && (
          <button type="button" className="link" onClick={() => setMode(mode === "login" ? "register" : "login")}>
            {mode === "login" ? "New here? Create an account" : "Have an account? Sign in"}
          </button>
        )}
      </form>
    </div>
  );
}
