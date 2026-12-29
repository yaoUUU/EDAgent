import { createInventoryTasks } from "#template-config";
import { taskModel } from "./task-fixture.js";

const [directory, name] = process.argv.slice(2);
const app = createInventoryTasks({ directory, model: taskModel(), sanitize: text => text });
await app.start(name, { maxPagesPerBatch: 1, onProgress(event) {
  if (event.completedBatches === 1 && event.batchId === "batch-2" && event.status === "running") {
    process.stdout.write(event.taskId + "\n", () => process.exit(17));
  }
} });
