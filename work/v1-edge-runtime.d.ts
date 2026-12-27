
declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): unknown;
};
declare module 'npm:@supabase/supabase-js@2.57.4' {
  export const createClient: typeof import('@supabase/supabase-js').createClient;
}
