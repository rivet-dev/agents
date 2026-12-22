import { setup } from "rivetkit";
import { qoderSession } from "./session";

export const registry = setup({ use: { qoderSession } });

registry.start();
