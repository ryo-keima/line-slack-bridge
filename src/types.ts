/** Subset of the LINE Messaging API webhook payload that this Worker reads. */

export interface LineMessage {
  id?: string;
  type: string;
  text?: string;
  fileName?: string;
  title?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
}

export interface LineSource {
  type?: string;
  userId?: string;
  groupId?: string;
  roomId?: string;
}

export interface LineEvent {
  type: string;
  webhookEventId?: string;
  /** Milliseconds since epoch. */
  timestamp?: number;
  source?: LineSource;
  deliveryContext?: { isRedelivery?: boolean };
  message?: LineMessage;
  /** memberJoined */
  joined?: { members?: Array<{ type?: string; userId?: string }> };
  /** memberLeft */
  left?: { members?: Array<{ type?: string; userId?: string }> };
}

export interface LineWebhookPayload {
  destination?: string;
  events?: LineEvent[];
}

export interface LineProfile {
  displayName: string;
  pictureUrl?: string;
}
