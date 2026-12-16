import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_SUPABASE } from './config.ts';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
}

const CONFIG_KEY = 'caisse-supabase-config';

/**
 * La clé "anon" de Supabase est une clé publique, prévue pour le navigateur.
 * La sécurité repose sur les règles RLS de la base (voir supabase/schema.sql).
 * Ne mets JAMAIS la clé "service_role" (secrète) dans cette application.
 */
export function loadSupabaseConfig(): SupabaseConfig | null {
  const envUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const envKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  if (envUrl && envKey) return { url: envUrl, anonKey: envKey };
  if (DEFAULT_SUPABASE) return DEFAULT_SUPABASE;
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SupabaseConfig;
      if (parsed.url && parsed.anonKey) return parsed;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function saveSupabaseConfig(config: SupabaseConfig | null) {
  if (config) localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  else localStorage.removeItem(CONFIG_KEY);
}

let client: SupabaseClient | null = null;
let clientKey = '';

export function getSupabase(config: SupabaseConfig): SupabaseClient {
  const key = config.url + config.anonKey;
  if (!client || clientKey !== key) {
    client = createClient(config.url, config.anonKey);
    clientKey = key;
  }
  return client;
}
