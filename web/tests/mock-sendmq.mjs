// Injected only into the test server. SendMQ traffic stays on loopback.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const prefix = "https://sendmq.com/";
  if (typeof input === "string" && input.startsWith(prefix)) {
    input = process.env.TEST_SENDMQ_ORIGIN + "/" + input.slice(prefix.length);
  }
  if (input === "https://oauth2.googleapis.com/token") input = process.env.TEST_SENDMQ_ORIGIN + "/google-test-token";
  if (input === "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)") input = process.env.TEST_SENDMQ_ORIGIN + "/google-test-account";
  if (input === "https://notify.invalid/dbraft") input = process.env.TEST_SENDMQ_ORIGIN + "/test-notification";
  for (const host of ["discord.com", "hooks.slack.com", "api.telegram.org", "api.pushover.net", "gotify.example.test", "ntfy.example.test"]) {
    if (typeof input === "string" && input.startsWith(`https://${host}/`)) input = `${process.env.TEST_SENDMQ_ORIGIN}/${input.slice(8)}`;
  }
  return realFetch(input, init);
};
