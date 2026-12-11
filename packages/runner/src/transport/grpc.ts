import * as grpc from "@grpc/grpc-js";

export function unaryRpc<T>(
  client: grpc.Client,
  method: grpc.MethodDefinition<unknown, unknown>,
  request: unknown,
  options: { timeoutMs: number; metadata?: grpc.Metadata; signal?: AbortSignal },
): Promise<T> {
  const { signal } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      call.cancel();
      reject(signal?.reason);
    };
    const call = client.makeUnaryRequest(
      method.path, method.requestSerialize, method.responseDeserialize, request,
      options.metadata ?? new grpc.Metadata(), { deadline: Date.now() + options.timeoutMs },
      (error, response) => {
        signal?.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve(response as T);
      },
    );
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
