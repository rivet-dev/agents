import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { setup } from "rivetkit";
import { agent } from "./agent";
import { github } from "./github";

export const registry = setup({ use: { agent } });

registry.start();

const app = new Hono();
app.route("/github", github);

serve({ fetch: app.fetch, port: 3000 });
