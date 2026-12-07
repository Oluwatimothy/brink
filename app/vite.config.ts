import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** Serves /api/* from ./api during local dev, mirroring Vercel functions. */
function localApi(): Plugin {
  return {
    name: "local-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/api/")) return next();
        const name = req.url.slice(5).split("?")[0];
        try {
          const mod = await server.ssrLoadModule(`/api/${name}.ts`);
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const raw = Buffer.concat(chunks).toString();
          const wrapped = {
            method: req.method,
            headers: req.headers,
            body: raw ? JSON.parse(raw) : {},
          };
          const out = {
            status(c: number) { res.statusCode = c; return out; },
            setHeader(k: string, v: string) { res.setHeader(k, v); },
            json(b: unknown) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(b)); },
          };
          await mod.default(wrapped, out);
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(e) }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  Object.assign(process.env, loadEnv(mode, process.cwd(), ""));
  return { plugins: [react(), localApi()] };
});
