import { LorzProvider, useLorz, useQuery, useTenant } from "@lorzobase/react";
import { createClient, type Tenant } from "@lorzobase/sdk";
import { useState } from "react";
import { createRoot } from "react-dom/client";

type Shift = { id: string; tenant_id: string; title: string };
function Club({ side }: { side: string }) {
  const [client] = useState(() => createClient({ url: location.origin, authMode: "token" }));
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [teams, setTeams] = useState<Tenant[]>([]);
  const [current, setCurrent] = useState<Tenant>();
  async function login() {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/demo-login");
      if (!response.ok) throw Error();
      const { password } = await response.json();
      await client.auth.signIn({ email: side + "@example.com", password });
      const list = (await client.tenants.list()).sort((a, b) => a.slug.localeCompare(b.slug));
      const [team] = list;
      if (!team) throw Error();
      client.tenants.switch(team.id);
      setTeams(list);
      setCurrent(team);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return current ? (
    <LorzProvider client={client}>
      {teams.length > 1 && (
        <nav aria-label="Membership">
          {teams.map((team) => (
            <button
              type="button"
              aria-pressed={team.id === current.id}
              key={team.id}
              onClick={() => {
                client.tenants.switch(team.id);
                setCurrent(team);
              }}
            >
              {team.name} · {team.role}
            </button>
          ))}
        </nav>
      )}
      <Board key={current.id} readOnly={current.role === "guest"} />
    </LorzProvider>
  ) : (
    <section>
      <h2>{side === "shared" ? "One account, two roles" : "Club " + side}</h2>
      <p>
        {side === "shared"
          ? "Schedule duties at North and view the South schedule as a guest."
          : "Sign in as the " + side + " club coordinator to see this team’s match duties."}
      </p>
      <button disabled={busy} onClick={login} type="button">
        {busy ? "Signing in…" : "Sign in to " + (side === "shared" ? "both" : side)}
      </button>
      {error && <p role="alert">Could not open this club. Check the demo server and retry.</p>}
    </section>
  );
}
function Board({ readOnly }: { readOnly: boolean }) {
  const { tenantId } = useTenant();
  const rows = useQuery((c) => c.from<Shift>("duties").select("id,title").order("title"), []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const client = useLorz();
  return (
    <section>
      <h2>Match duties</h2>
      {rows.loading ? (
        <p role="status">Loading duties…</p>
      ) : rows.error ? (
        <button type="button" onClick={() => rows.refetch()}>
          Retry loading duties
        </button>
      ) : rows.data?.length ? (
        <ul>
          {rows.data.map((row) => (
            <li key={row.id}>{row.title}</li>
          ))}
        </ul>
      ) : (
        <p>No duties scheduled.</p>
      )}
      {readOnly ? (
        <p>Read-only access</p>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const title = String(new FormData(form).get("title") ?? "").trim();
            if (!title || !tenantId || busy) return;
            setBusy(true);
            setProblem(false);
            try {
              await client.from<Shift>("duties").insert({ tenant_id: tenantId, title });
              form.reset();
              await rows.refetch();
            } catch {
              setProblem(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            New duty
            <input required name="title" maxLength={70} placeholder="e.g. Welcome the visiting team" />
          </label>
          <button disabled={busy} type="submit">
            {busy ? "Saving…" : "Add duty"}
          </button>
        </form>
      )}
      {problem && <p role="alert">Could not save this duty. Please retry.</p>}
    </section>
  );
}
function Demo() {
  const [side, setSide] = useState("north");
  return (
    <>
      <header>
        <strong>LorzoBase</strong> / Club demo
      </header>
      <h1>
        One court.
        <br />
        Two clubs.
      </h1>
      <p>Each coordinator can see only their own team’s schedule.</p>
      <nav aria-label="Demo account">
        {["north", "south", "shared"].map((s) => (
          <button type="button" key={s} aria-pressed={side === s} onClick={() => setSide(s)}>
            {s === "north" ? "North" : s === "shared" ? "Shared account" : "South"}
          </button>
        ))}
      </nav>
      <Club key={side} side={side} />
      <footer>Local demo · Synthetic accounts · PostgreSQL row-level security</footer>
    </>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Demo />);
