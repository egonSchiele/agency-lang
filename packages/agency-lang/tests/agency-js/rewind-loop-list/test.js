import { main, rewindFrom } from "./agent.js";
import { writeFileSync } from "fs";

const fresh = await main();
const rewound = await rewindFrom(fresh.data.cp, { items: ["x", "y"] });

writeFileSync(
  "__result.json",
  JSON.stringify({ fresh: fresh.data.seen, rewound: rewound.data.seen }, null, 2),
);
