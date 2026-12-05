import { createContext } from "react";
import type { Message } from "../../src/client-protocol/index.js";

/** The owner's steers shown inside the reply card being rendered (see foldRunSteers). */
export const RunSteersContext = createContext<readonly Message[] | undefined>(undefined);
