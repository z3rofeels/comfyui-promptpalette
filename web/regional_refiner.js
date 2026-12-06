import { app } from "../../scripts/app.js";
import {
  REFINER_NODE_TYPE,
  attachRefinerPersistence,
} from "./editor/regional_refiner_state.js";

app.registerExtension({
  name: "z3rofeels.PromptPaletteRegionalRefiner",

  nodeCreated(node) {
    if (
      node?.comfyClass !== REFINER_NODE_TYPE
      && node?.type !== REFINER_NODE_TYPE
    ) {
      return;
    }
    attachRefinerPersistence(node);
  },
});
