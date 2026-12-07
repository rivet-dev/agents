import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { setup } from "rivetkit";
import { agent } from "./agent";
import { linearRoutes } from "./linear";

export const registry = setup({ use: { agent } });

registry.start();

const app = new Hono();
app.route("/linear", linearRoutes);

serve({ fetch: app.fetch, port: 3000 });
