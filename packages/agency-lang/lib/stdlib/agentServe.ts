// What Agency code imports to serve an `agency agent` session to other
// agents on the machine. The work is in lib/serve/agent. `std::connect`
// reads the list through lib/stdlib/agentList.ts. See
// docs/dev/agents/agent-listening.md.
export { _answeringPolicy } from "../serve/agent/answeringPolicy.js";
export { _servedSettings, _startServing } from "../serve/agent/serveSession.js";
