import type pg from 'pg'

export interface TeamSubscriptionAuthorizer {
  authorizedParticipants?(sessionIds: string[], userIds: number[], db?: pg.PoolClient): Promise<Map<string,Set<number>>>
  sharedHighWater?(userId:number,sessionId:string):Promise<number>
  canSubscribe(userId: number, sessionId: string): Promise<boolean>
}

export interface TeamSubscriptionNotifier {
  event(sessionId: string, participantUserIds: number[], event: unknown): void
  revoked(sessionId: string, userId: number): void
}
