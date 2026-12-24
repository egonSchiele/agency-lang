// Imported first, because agent.js reads these as it loads.

// The runner sets this in CI, and the mock client would then answer in place
// of the servers test.js makes.
delete process.env.AGENCY_LLM_MOCKS;
// smoltalk posts its log only when this is set.
process.env.STATELOG_SMOLTALK_API_KEY = "fake-log-key";
// Takes the place of a real key in the environment.
process.env.OPENAI_API_KEY = "fake-openai-key";
