// Keep the error detail policy consistent across the gateway and both subgraphs.
export const includeApolloStacktraces = (env = process.env) => env.NODE_ENV !== 'production';
