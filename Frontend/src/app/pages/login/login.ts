import { Component, signal, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Location } from '@angular/common';
import { Auth } from '../../services/auth';

type LoginStep = 'email' | 'otp';

const ALLOWED_EMAILS = [
  'admin@gmail.com',
  'dhruvikrathod1995@gmail.com',
  'mahakarshan@gmail.com',
  'codeflare@gmail.com'
];
const DEFAULT_OTP = '123456';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './login.html',
  styleUrl: './login.scss'
})
export class Login {
  private auth = inject(Auth);

  step = signal<LoginStep>('email');

  email = signal('');
  isSubmitting = signal(false);

  otp = signal('');
  isVerifying = signal(false);

  errorMessage = signal('');

  toastVisible = signal(false);
  toastTitle = signal('');
  toastMessage = signal('');
  private toastTimeout: any;

  constructor(private router: Router, private location: Location) {}

  goBack(): void {
    this.location.back();
  }

  closeLogin(): void {
    this.router.navigate(['/']);
  }

  private showToast(title: string, message: string): void {
    this.toastTitle.set(title);
    this.toastMessage.set(message);
    this.toastVisible.set(true);
    clearTimeout(this.toastTimeout);
    this.toastTimeout = setTimeout(() => {
      this.toastVisible.set(false);
    }, 4000);
  }

  onSendOtp(): void {
    this.errorMessage.set('');
    const email = this.email().trim().toLowerCase();

    if (!email) {
      this.errorMessage.set('Please enter your email.');
      return;
    }

    if (!ALLOWED_EMAILS.includes(email)) {
      this.errorMessage.set('Access restricted. Please use an authorized email.');
      return;
    }

    this.isSubmitting.set(true);

    setTimeout(() => {
      this.isSubmitting.set(false);
      this.step.set('otp');
      this.showToast('OTP sent', 'Enter OTP (123456) to continue.');
    }, 300);
  }

  async onVerifyOtp(): Promise<void> {
    this.errorMessage.set('');

    if (!this.otp() || this.otp().length !== 6) {
      this.errorMessage.set('Please enter a valid 6-digit OTP.');
      return;
    }

    if (this.otp() !== DEFAULT_OTP) {
      this.errorMessage.set('Invalid OTP. Please enter 123456.');
      return;
    }

    this.isVerifying.set(true);
    try {
      await this.auth.signInWithEmailAndOtp(this.email().trim().toLowerCase(), this.otp());
      this.router.navigate(['/dashboard']);
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Login failed. Please try again.');
    } finally {
      this.isVerifying.set(false);
    }
  }

  onUseAnotherEmail(): void {
    this.step.set('email');
    this.otp.set('');
    this.errorMessage.set('');
  }

  maskedEmail(): string {
    const value = this.email();
    const atIndex = value.indexOf('@');
    if (atIndex <= 1) return value;

    const visible = value.slice(0, Math.min(3, atIndex));
    const domain = value.slice(atIndex);
    return `${visible}${'*'.repeat(Math.max(atIndex - visible.length, 0))}${domain}`;
  }
}
