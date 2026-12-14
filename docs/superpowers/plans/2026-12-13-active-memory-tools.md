# Offer memory tools only while memory is active

The coding agent and the coordinator’s researcher both use `memoryTools()`.
When memory is off, `remember` saves nothing and `recall` returns an empty
string even after approval.

1. Check `isMemoryActive()` in `memoryTools()` whenever an agent builds
   its tool list. Return `remember` and `recall` only for an active branch.
2. Update the tool list tests and check both agents’ model requests with
   memory on and off. Use the scripted model.
3. Update the docs and rebuild the standard library. Leave direct memory
   calls, settings and stored facts unchanged.
