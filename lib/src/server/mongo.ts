import { MongoClient, type Collection, type Document } from "mongodb";

const globalForMongo = globalThis as typeof globalThis & {
  __halflifeMongoClients?: Map<string, Promise<MongoClient>>;
};

function clients(): Map<string, Promise<MongoClient>> {
  if (!globalForMongo.__halflifeMongoClients) globalForMongo.__halflifeMongoClients = new Map();
  return globalForMongo.__halflifeMongoClients;
}

/**
 * Cache one MongoClient per URI on the global object so Vercel warm invocations
 * reuse the connection pool instead of opening a new cluster connection per request.
 */
export function mongoClient(uri: string): Promise<MongoClient> {
  const cache = clients();
  const existing = cache.get(uri);
  if (existing) return existing;

  const client = new MongoClient(uri, {
    appName: "halflife",
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 5_000,
    connectTimeoutMS: 5_000,
  });
  const promise = client.connect().catch((error: unknown) => {
    cache.delete(uri);
    throw error;
  });
  cache.set(uri, promise);
  return promise;
}

export async function mongoCollection<T extends Document>(
  uri: string,
  dbName: string,
  name: string,
): Promise<Collection<T>> {
  const client = await mongoClient(uri);
  return client.db(dbName).collection<T>(name);
}
