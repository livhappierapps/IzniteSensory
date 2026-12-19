import Whop from "@whop/sdk";

let clientPromise: Promise<Whop> | null = null;

async function initWhopClient(): Promise<Whop> {
  // Set WHOP_API_KEY in the deployment environment.
  // Get a key at: app.whop.com → Settings → API Keys
  if (process.env.WHOP_API_KEY) {
    return new Whop({ apiKey: process.env.WHOP_API_KEY });
  }

  throw new Error(
    "Whop not configured. Set WHOP_API_KEY in the environment.",
  );
}

export function getWhopClient(): Promise<Whop> {
  if (!clientPromise) {
    clientPromise = initWhopClient().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}
