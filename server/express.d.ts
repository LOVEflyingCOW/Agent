import "express";

declare global {
  namespace Express {
    interface AuthUser {
      id: string;
      email: string;
      displayName: string;
    }

    interface AuthSession {
      id: string;
      csrfHash: string;
      expiresAt: string;
      mfaVerifiedAt: string | null;
      reauthenticatedAt: string | null;
    }

    interface AuthContext {
      sessionHash: string;
      user: AuthUser;
      session: AuthSession;
    }

    interface WorkspaceAccess {
      workspaceId: string;
      userId: string;
      role: "owner" | "viewer";
    }

    interface WorkerCapabilities {
      roles?: string[];
      sandbox?: string;
      [key: string]: unknown;
    }

    interface WorkerRecord {
      id: string;
      workspaceId: string;
      name: string;
      role: string;
      leaseSeconds: number;
      capabilities: WorkerCapabilities;
      [key: string]: unknown;
    }

    interface SseLifecycle {
      readonly scope: string;
      readonly outcome: string | null;
      markOutcome(value: string): string | null;
      markSlowClient(): string | null;
      finalize(value?: string): string | null;
    }

    interface Request {
      auth: AuthContext;
      tenantWorkspaceId: string;
      worker: WorkerRecord;
      workspaceAccess: WorkspaceAccess;
      requestId: string;
    }

    interface Response {
      tandemSseLifecycle?: SseLifecycle;
    }
  }
}
