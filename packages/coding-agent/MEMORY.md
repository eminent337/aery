# Aery Project Memory

## Process Lessons & Architecture Fixes

### 1. Parallel Subagent Dispatch & Detached Execution
- **Issue**: Parallel agents previously blocked the coordinator turn via synchronous `session.waitForIdle()` loops, preventing user interaction while agents worked.
- **Fix**: Enabled `"async.enabled": true` by default and updated `TaskTool` to execute parallel subagents as detached background jobs (`AsyncJobManager`), returning immediately so the coordinator attends to user queries while workers run. Results wake the coordinator via reactive follow-ups (`session.yieldQueue`).

### 2. Artifact Protocol Recovery (UUID & Alphanumeric Support)
- **Issue**: Subagent reports compacted into `artifact://<uuid>` could not be read back because `ArtifactProtocolHandler` strictly checked `/^\d+$/` and rejected non-numeric IDs.
- **Fix**: Relaxed `ArtifactProtocolHandler` in `src/internal-urls/artifact-protocol.ts` to accept UUIDs, alphanumeric IDs, bracketed IDs (`artifact://<id>`), and numeric IDs, resolving against `${id}.*`, `${id}.md`, `${id}.log`, and exact filename stems across active artifact stores. Compacted or truncated outputs can now always be retrieved without data loss.
