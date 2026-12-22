import { useEffect, type ReactNode } from "react";
import { Shell } from "./components/Shell.tsx";
import { Empty } from "./components/ui.tsx";
import { PRODUCT } from "./lib/domain.ts";
import { href, Link, useLocation } from "./lib/router.tsx";
import { TracePage } from "./screens/Trace.tsx";
import { Settings } from "./screens/Settings.tsx";
import { Fixer } from "./screens/Fixer.tsx";
import { Dream } from "./screens/Dream.tsx";
import { Traces } from "./screens/Traces.tsx";

/** The route table: an address pattern, its page title, and the screen. /monitor opens the Traces list. */
const ROUTES: Array<{ pattern: RegExp; title: string; render: (m: RegExpMatchArray) => ReactNode }> = [
  { pattern: /^\/monitor(\/traces)?$/, title: "Traces", render: () => <Traces /> },
  { pattern: /^\/monitor\/traces\/([^/]+)$/, title: "Trace", render: (m) => <TracePage id={decodeURIComponent(m[1] ?? "")} /> },
  { pattern: /^\/monitor\/fixer$/, title: "Fixer", render: () => <Fixer /> },
  { pattern: /^\/monitor\/dream$/, title: "Dream", render: () => <Dream /> },
  { pattern: /^\/monitor\/settings$/, title: "Settings", render: () => <Settings /> },
];

export function App() {
  const loc = useLocation();
  const route = ROUTES.map((r) => ({ r, m: loc.path.match(r.pattern) })).find((x) => x.m);
  useEffect(() => {
    document.title = route ? `${route.r.title} · ${PRODUCT.monitor}` : PRODUCT.monitor;
  }, [route?.r.title]);
  return (
    <Shell>
      {route?.m ? (
        route.r.render(route.m)
      ) : (
        <Empty title="No screen at this address">
          <Link to={href("/monitor/traces")}>Go to the traces</Link>
        </Empty>
      )}
    </Shell>
  );
}
