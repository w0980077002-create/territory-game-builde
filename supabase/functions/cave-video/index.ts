import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { handleVideo } from './handler.ts';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  {auth:{persistSession:false,autoRefreshToken:false}});
Deno.serve(req => handleVideo(req, {
  enabled: Deno.env.get('TERRITORY_VIDEO_ENABLED') === 'true',
  zone: Deno.env.get('TERRITORY_MONETAG_ZONE') ?? '',
  secret: Deno.env.get('TERRITORY_MONETAG_POSTBACK_KEY') ?? '',
  async identify(token) {
    const {data,error} = await db.auth.getUser(token);
    return error ? null : data.user?.id ?? null;
  },
  async call(args) {
    const {data,error} = await db.rpc('territory_cave_video_v1',args);
    if (error) throw error;
    return data;
  },
}));
