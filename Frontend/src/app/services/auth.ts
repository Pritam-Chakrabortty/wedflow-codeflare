import { Injectable } from '@angular/core';
import { environment } from '../../environments/environment';

export interface AuthUser {
  id: number | string;
  email: string;
  role?: string;
  workspace_id?: number | string | null;
  first_name?: string | null;
  last_name?: string | null;
  phone_number?: string | null;
  staff_name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phoneNumber?: string | null;
  staffName?: string | null;
}

export interface AuthSession {
  token: string;
  user: AuthUser;
  loginTime: number; // timestamp in ms when user logged in
}

const LIMITED_EXPIRY_EMAILS = [
  'dhruvikrathod1995@gmail.com',
  'codeflare@gmail.com'
];
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000; // 24 hours

@Injectable({
  providedIn: 'root',
})
export class Auth {
  private readonly storageKey = 'wedflow_auth';
  private useSessionStorage = false;

  constructor() {
    if (!this.isLocalStorageAvailable()) {
      this.useSessionStorage = true;
    }
  }

  private getStorage(): Storage {
    return this.useSessionStorage ? sessionStorage : localStorage;
  }

  setSession(token: string, user: AuthUser): void {
    try {
      const session: AuthSession = {
        token,
        user,
        loginTime: Date.now(),
      };
      this.getStorage().setItem(this.storageKey, JSON.stringify(session));
    } catch (error) {
      console.error('Failed to save session:', error);
    }
  }

  getSession(): AuthSession | null {
    try {
      const raw = this.getStorage().getItem(this.storageKey);
      if (!raw) return null;
      const session = JSON.parse(raw) as AuthSession;
      
      // If demo/client email, enforce 24-hour expiration from first login
      const email = (session.user?.email || '').trim().toLowerCase();
      if (LIMITED_EXPIRY_EMAILS.includes(email) && session.loginTime) {
        if (Date.now() - session.loginTime > TWENTY_FOUR_HOURS_MS) {
          this.clearSession();
          return null;
        }
      }

      return session;
    } catch {
      this.clearSession();
      return null;
    }
  }

  isSessionExpired(): boolean {
    try {
      const raw = this.getStorage().getItem(this.storageKey);
      if (!raw) return true;
      const session = JSON.parse(raw) as AuthSession;
      const email = (session.user?.email || '').trim().toLowerCase();
      
      if (LIMITED_EXPIRY_EMAILS.includes(email) && session.loginTime) {
        return Date.now() - session.loginTime > TWENTY_FOUR_HOURS_MS;
      }
      return false;
    } catch {
      return true;
    }
  }

  getToken(): string | null {
    return this.getSession()?.token ?? null;
  }

  getUser(): AuthUser | null {
    return this.getSession()?.user ?? null;
  }

  isAuthenticated(): boolean {
    return !!this.getToken() && !this.isSessionExpired();
  }

  clearSession(): void {
    try {
      this.getStorage().removeItem(this.storageKey);
    } catch (error) {
      console.error('Failed to clear session:', error);
    }
  }

  async signInWithEmailAndOtp(email: string, otp: string): Promise<void> {
    const response = await fetch(`${environment.apiUrl}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => null);
      throw new Error(errData?.error || 'Authentication failed');
    }

    const data = await response.json();
    if (data?.token && data?.user) {
      this.setSession(data.token, data.user);
    }
  }

  isLocalStorageAvailable(): boolean {
    try {
      const testKey = '__localStorage_test__';
      localStorage.setItem(testKey, 'test');
      localStorage.removeItem(testKey);
      return true;
    } catch {
      return false;
    }
  }
}
