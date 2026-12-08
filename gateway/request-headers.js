/** Forward normalized client metadata from the gateway to internal subgraphs. */
export function forwardClientHeaders(request, context) {
  if (context.authorization) request.http.headers.set('authorization', context.authorization);
  if (context.clientIp) request.http.headers.set('x-forwarded-for', context.clientIp);
  if (context.userAgent) request.http.headers.set('user-agent', context.userAgent);
}
