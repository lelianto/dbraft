export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    (await import("./lib/managed-notifications")).startManagedNotifications();
    const workers = await import("./lib/managed-worker");
    const storage = await import("./lib/storage-sampling");
    workers.startManagedSchedules();
    workers.registerGracefulShutdown(storage.stopStorageSampling);
    storage.startStorageSampling();
  }
}
