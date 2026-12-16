import type { SupabaseConfig } from './supabase.ts';

/**
 * Configuration Supabase intégrée au site : les vendeurs n'ont rien à régler,
 * ils ouvrent le lien et les ventes se sauvegardent en ligne automatiquement.
 * La clé "publishable" est publique et prévue pour le navigateur.
 * Ne jamais mettre ici la clé secrète "service_role".
 * Projet : caisse-evenementielle (région Paris), créé le 16 décembre 2026.
 */
export const DEFAULT_SUPABASE: SupabaseConfig | null = {
  url: 'https://vpjgztmmhqtdcumfpzhw.supabase.co',
  anonKey: 'sb_publishable_r1-i4j89rs50OOp8Dvexzg_DWgHdGgV',
};
