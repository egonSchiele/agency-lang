// Sets an environment variable from JavaScript, which a host may do and
// `setEnv` may not: it refuses names that change what a program may do.
export function setHostEnv(name, value) {
  process.env[name] = value;
}
