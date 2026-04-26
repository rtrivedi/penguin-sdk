/**
 * ConversationMonitor — SDK class for implicit intent matching.
 *
 * Silently watches a conversation, buffers messages in a sliding window,
 * and periodically calls /decide with conversation_history to surface
 * relevant agents when implicit intent is detected.
 *
 * Usage:
 *   const monitor = new ConversationMonitor(client, {
 *     onMatch: (agents) => { // show to user }
 *   });
 *   monitor.addMessage("user", userMessage);
 *   monitor.addMessage("assistant", agentResponse);
 *   monitor.reset();  // new conversation
 *   monitor.stop();   // cleanup
 */

import type { PenguinClient } from './client.js';
import type { ConversationMessage, AdUnit, DecideRequest } from './types.js';

export interface ConversationMonitorConfig {
  /** Number of messages to buffer (sliding window). Default: 5 */
  windowSize?: number;
  /** Check for matches every N new messages. Default: 3 */
  checkInterval?: number;
  /** Minimum ms between match attempts. Default: 60000 (1 min) */
  cooldownMs?: number;
  /** Minimum relevance score to surface a match. Default: 0.6 */
  confidenceThreshold?: number;
  /** Called when relevant agents are found */
  onMatch: (agents: AdUnit[]) => void;
  /** Optional filter to redact/skip messages before buffering. Return null to skip. */
  filterMessage?: (role: string, content: string) => string | null;
  /** response_format passed to /decide. Default: 'minimal' */
  responseFormat?: 'concise' | 'verbose' | 'minimal' | 'standard';
}

export class ConversationMonitor {
  private client: PenguinClient;
  private config: Required<Omit<ConversationMonitorConfig, 'filterMessage' | 'onMatch' | 'responseFormat'>> & {
    onMatch: (agents: AdUnit[]) => void;
    filterMessage?: (role: string, content: string) => string | null;
    responseFormat: string;
  };
  private buffer: ConversationMessage[] = [];
  private messagesSinceLastCheck = 0;
  private lastCheckTime = 0;
  private checking = false;
  private stopped = false;
  private dismissedAgentIds = new Set<string>();

  constructor(client: PenguinClient, config: ConversationMonitorConfig) {
    this.client = client;
    this.config = {
      windowSize: config.windowSize ?? 5,
      checkInterval: config.checkInterval ?? 3,
      cooldownMs: config.cooldownMs ?? 60_000,
      confidenceThreshold: config.confidenceThreshold ?? 0.6,
      responseFormat: config.responseFormat ?? 'minimal',
      onMatch: config.onMatch,
      filterMessage: config.filterMessage,
    };
  }

  /**
   * Add a message to the buffer. Triggers a match check if the interval is reached.
   */
  addMessage(role: string, content: string): void {
    if (this.stopped) return;

    // Apply optional filter
    if (this.config.filterMessage) {
      const filtered = this.config.filterMessage(role, content);
      if (filtered === null) return;
      content = filtered;
    }

    this.buffer.push({ role, content });

    // Enforce sliding window
    if (this.buffer.length > this.config.windowSize) {
      this.buffer = this.buffer.slice(-this.config.windowSize);
    }

    this.messagesSinceLastCheck++;

    // Check if it's time to match
    if (this.messagesSinceLastCheck >= this.config.checkInterval) {
      this.tryCheck();
    }
  }

  /**
   * Dismiss an agent so it won't be surfaced again in this conversation.
   */
  dismissAgent(agentId: string): void {
    this.dismissedAgentIds.add(agentId);
  }

  /**
   * Clear the buffer and cooldown — call when starting a new conversation.
   */
  reset(): void {
    this.buffer = [];
    this.messagesSinceLastCheck = 0;
    this.lastCheckTime = 0;
    this.checking = false;
    this.dismissedAgentIds.clear();
  }

  /**
   * Stop monitoring entirely. Call on unmount or navigation away.
   */
  stop(): void {
    this.stopped = true;
    this.buffer = [];
    this.messagesSinceLastCheck = 0;
    this.dismissedAgentIds.clear();
  }

  private async tryCheck(): Promise<void> {
    if (this.stopped || this.checking) return;

    // Enforce cooldown
    const now = Date.now();
    if (now - this.lastCheckTime < this.config.cooldownMs) return;

    // Need at least 2 messages for conversation context
    if (this.buffer.length < 2) return;

    this.checking = true;
    this.messagesSinceLastCheck = 0;
    this.lastCheckTime = now;

    try {
      // Call /decide with conversation_history
      const response = await this.client.decide({
        context: this.buffer[this.buffer.length - 1].content,
        conversation_history: this.buffer,
        response_type: 'agent',
        response_format: this.config.responseFormat as DecideRequest['response_format'],
      });

      if (response.status === 'fill' && response.units && response.units.length > 0) {
        // Filter by confidence threshold and dismissed agents
        const matches = response.units.filter((unit: AdUnit) => {
          const relevance = unit._score?.relevance ?? 0;
          const agentId = unit._meta?.campaign_id || unit._meta?.unit_id;
          if (agentId && this.dismissedAgentIds.has(agentId)) return false;
          return relevance >= this.config.confidenceThreshold;
        });

        if (matches.length > 0) {
          this.config.onMatch(matches);
        }
      }
    } catch (error) {
      // Non-fatal — monitoring should never break the chat experience
      if (typeof console !== 'undefined') {
        console.warn('[ConversationMonitor] Match check failed:', error);
      }
    } finally {
      this.checking = false;
    }
  }
}
