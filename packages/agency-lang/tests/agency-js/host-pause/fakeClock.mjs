// Imported before agent.js, which reads the setting when it loads. Every
// guard then runs on a clock that moves only when a helper moves it.
process.env.AGENCY_FAKE_CLOCK = "1";
