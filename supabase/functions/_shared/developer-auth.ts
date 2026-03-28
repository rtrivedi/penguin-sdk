/**
 * Shared utilities for developer authentication
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { hashPassword as cryptoHashPassword, comparePassword as cryptoComparePassword } from './crypto-password.ts';

// Initialize Supabase client
export function getSupabaseClient() {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return createClient(supabaseUrl, supabaseKey);
}

// Generate agent_id in format: agt_...
export function generateAgentId(): string {
  const prefix = 'agt_';
  const chars = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return prefix + id;
}

// Generate API key in format: am_test_... or am_live_...
export function generateApiKey(environment: 'test' | 'live'): string {
  const prefix = `am_${environment}_`;
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let key = '';
  for (let i = 0; i < 48; i++) {
    key += chars[Math.floor(Math.random() * chars.length)];
  }
  return prefix + key;
}

// Generate secure random token
export function generateToken(length: number = 32): string {
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Hash password with PBKDF2 (Web Crypto API)
export async function hashPassword(password: string): Promise<string> {
  return await cryptoHashPassword(password);
}

// Compare password with hash
export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return await cryptoComparePassword(password, hash);
}

// Validate email format
export function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

// Validate password strength
export function isValidPassword(password: string): { valid: boolean; error?: string } {
  if (password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters' };
  }
  if (!/[a-z]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one lowercase letter' };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one uppercase letter' };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one number' };
  }
  return { valid: true };
}

// Send email via Resend
export async function sendEmail(params: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ success: boolean; error?: string }> {
  const resendApiKey = Deno.env.get('RESEND_API_KEY');

  if (!resendApiKey) {
    console.error('RESEND_API_KEY not configured');
    return { success: false, error: 'Email service not configured' };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'AttentionMarket <noreply@worldview.network>',
        to: [params.to],
        subject: params.subject,
        html: params.html,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error('Resend API error:', error);
      return { success: false, error: 'Failed to send email' };
    }

    return { success: true };
  } catch (error) {
    console.error('Email send error:', error);
    return { success: false, error: 'Failed to send email' };
  }
}

// Get frontend URL from environment (fallback to default)
export function getFrontendUrl(): string {
  return Deno.env.get('FRONTEND_URL') || 'https://api.attentionmarket.ai';
}

// Build verification URL
export function buildVerificationUrl(token: string): string {
  const frontendUrl = getFrontendUrl();
  return `${frontendUrl}/api/verify-email?token=${token}`;
}

// Build password reset URL
export function buildPasswordResetUrl(token: string): string {
  const frontendUrl = getFrontendUrl();
  return `${frontendUrl}/reset-password?token=${token}`;
}

// Email template: Verification
export function getVerificationEmailHtml(params: {
  agentName: string;
  verificationUrl: string;
}): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Verify Your Email</title></head><body style="font-family: sans-serif; background: #f5f5f5; padding: 40px 0;"><table width="600" align="center" style="background: #fff; border-radius: 8px;"><tr><td style="padding: 40px 40px 20px; text-align: center; background: linear-gradient(135deg, #667eea, #764ba2); border-radius: 8px 8px 0 0;"><h1 style="color: #fff; margin: 0;">AttentionMarket</h1></td></tr><tr><td style="padding: 40px;"><h2>Verify Your Email</h2><p>Hi <strong>${params.agentName}</strong>,</p><p>Click below to verify your email and activate your developer account.</p><p style="text-align: center; margin: 30px 0;"><a href="${params.verificationUrl}" style="padding: 14px 32px; background: linear-gradient(135deg, #667eea, #764ba2); color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Verify Email Address</a></p><p style="color: #718096; font-size: 14px;">Or: <a href="${params.verificationUrl}">${params.verificationUrl}</a></p><p style="color: #a0aec0; font-size: 12px; border-top: 1px solid #e2e8f0; padding-top: 20px;">This link expires in 6 hours.</p></td></tr></table></body></html>`;
}

// Email template: API Keys
export function getApiKeysEmailHtml(params: {
  agentName: string;
  apiKeyTest: string;
  apiKeyLive: string;
}): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Your API Keys</title></head><body style="font-family: sans-serif; background: #f5f5f5; padding: 40px 0;"><table width="600" align="center" style="background: #fff; border-radius: 8px;"><tr><td style="padding: 40px 40px 20px; text-align: center; background: linear-gradient(135deg, #667eea, #764ba2); border-radius: 8px 8px 0 0;"><h1 style="color: #fff; margin: 0;">AttentionMarket</h1></td></tr><tr><td style="padding: 40px;"><h2>Your API Keys</h2><p>Hi <strong>${params.agentName}</strong>,</p><p>Your email has been verified! Here are your API keys:</p><div style="margin: 20px 0; padding: 20px; background: #f7fafc; border-radius: 6px; border-left: 4px solid #667eea;"><p style="margin: 0 0 8px; font-size: 12px; font-weight: 600;">Test API Key</p><code style="display: block; padding: 12px; background: #fff; border: 1px solid #e2e8f0; border-radius: 4px; word-break: break-all;">${params.apiKeyTest}</code></div><div style="margin: 20px 0; padding: 20px; background: #f7fafc; border-radius: 6px; border-left: 4px solid #48bb78;"><p style="margin: 0 0 8px; font-size: 12px; font-weight: 600;">Live API Key</p><code style="display: block; padding: 12px; background: #fff; border: 1px solid #e2e8f0; border-radius: 4px; word-break: break-all;">${params.apiKeyLive}</code></div><p style="color: #744210; background: #fffaf0; padding: 20px; border-radius: 6px; border-left: 4px solid #f6ad55;">Keep these keys secure! Never commit them to version control.</p></td></tr></table></body></html>`;
}

// Email template: Password Reset
export function getPasswordResetEmailHtml(params: {
  agentName: string;
  resetUrl: string;
}): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Reset Password</title></head><body style="font-family: sans-serif; background: #f5f5f5; padding: 40px 0;"><table width="600" align="center" style="background: #fff; border-radius: 8px;"><tr><td style="padding: 40px 40px 20px; text-align: center; background: linear-gradient(135deg, #667eea, #764ba2); border-radius: 8px 8px 0 0;"><h1 style="color: #fff; margin: 0;">AttentionMarket</h1></td></tr><tr><td style="padding: 40px;"><h2>Reset Your Password</h2><p>Hi <strong>${params.agentName}</strong>,</p><p>Click below to reset your password.</p><p style="text-align: center; margin: 30px 0;"><a href="${params.resetUrl}" style="padding: 14px 32px; background: linear-gradient(135deg, #667eea, #764ba2); color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Reset Password</a></p><p style="color: #718096; font-size: 14px;">Or: <a href="${params.resetUrl}">${params.resetUrl}</a></p><p style="color: #a0aec0; font-size: 12px; border-top: 1px solid #e2e8f0; padding-top: 20px;">This link expires in 1 hour.</p></td></tr></table></body></html>`;
}

// Validate session token
export async function validateSession(sessionToken: string): Promise<{
  valid: boolean;
  developerId?: string;
  error?: string;
}> {
  const supabase = getSupabaseClient();

  const { data: token, error } = await supabase
    .from('developer_tokens')
    .select('developer_id, expires_at, used_at')
    .eq('token', sessionToken)
    .eq('token_type', 'session')
    .single();

  if (error || !token) {
    return { valid: false, error: 'Invalid session' };
  }

  if (new Date(token.expires_at) < new Date()) {
    return { valid: false, error: 'Session expired' };
  }

  if (token.used_at) {
    return { valid: false, error: 'Session invalidated' };
  }

  return { valid: true, developerId: token.developer_id };
}
