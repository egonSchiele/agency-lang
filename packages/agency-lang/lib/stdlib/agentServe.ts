// What Agency code imports to serve an `agency agent` session to other
// agents on the machine, and to find the sessions that are serving. The
// work is in lib/serve/agent. See docs/dev/agents/agent-listening.md.
export { _answeringPolicy } from "../serve/agent/answeringPolicy.js";
export { _servedSettings, _startServing } from "../serve/agent/serveSession.js";
export { _servingAddress, _servingAgents, _servingFolder } from "../serve/agent/servingRegistry.js";
