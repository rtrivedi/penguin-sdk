import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
serve(async (req)=>{
  const openaiKey = Deno.env.get('OPENAI_API_KEY');
  return new Response(JSON.stringify({
    has_openai_key: !!openaiKey,
    key_length: openaiKey?.length || 0,
    key_prefix: openaiKey?.substring(0, 7) || 'N/A'
  }), {
    headers: {
      'Content-Type': 'application/json'
    }
  });
});
