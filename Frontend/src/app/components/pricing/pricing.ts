import { Component, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { PricingCard, PricingPlan } from './pricing-card/pricing-card';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-pricing',
  standalone: true,
  imports: [CommonModule, FormsModule, PricingCard],
  templateUrl: './pricing.html',
  styleUrl: './pricing.scss',
})
export class Pricing {
  isModalOpen = signal(false);
  selectedPlan = signal<PricingPlan | null>(null);

  name = signal('');
  contactNumber = signal('');
  email = signal('');
  message = signal('');

  isSubmitting = signal(false);
  errorMessage = signal('');
  successMessage = signal('');

  pricingPlans: PricingPlan[] = [
    {
      id: 'essential',
      tag: 'ESSENTIAL',
      name: 'Essential Plan',
      highlight: false,
      features: [
        'Up to 5 team members',
        'Booking & client management',
        'Basic crew scheduling',
        'Payment tracking',
        'Email reminders',
      ],
      buttonText: 'Get Started',
    },
    {
      id: 'advanced',
      tag: 'ADVANCED',
      name: 'Advanced Plan',
      highlight: true,
      badge: 'Most Popular',
      features: [
        'Up to 15 team members',
        'Everything in Essential',
        'Equipment checkout tracking',
        'Production task workflow',
        'Multi-location support',
        'Advanced analytics',
      ],
      buttonText: 'Start Free Trial',
    },
    {
      id: 'ultimate',
      tag: 'ULTIMATE',
      name: 'Ultimate Plan',
      highlight: false,
      features: [
        'Unlimited team members',
        'Everything in Advanced',
        'Multi-studio / branch support',
        'Custom branding & logo',
        'Priority support',
        'API access',
      ],
      buttonText: 'Contact Sales',
    },
  ];

  openInquiry(plan: PricingPlan): void {
    this.selectedPlan.set(plan);
    this.name.set('');
    this.contactNumber.set('');
    this.email.set('');
    this.message.set('');
    this.errorMessage.set('');
    this.successMessage.set('');
    this.isModalOpen.set(true);
  }

  closeModal(): void {
    if (this.isSubmitting()) return;
    this.isModalOpen.set(false);
  }

  private isValidWhatsAppNumber(phone: string): boolean {
    if (!/^\+?[1-9]\d{9,14}$/.test(phone)) return false;
    const digits = phone.replace(/^\+/, '');
    const local = digits.length > 10 ? digits.slice(-10) : digits;

    // Reject all same digits (e.g. 9999999999, 1111111111)
    if (/^(\d)\1+$/.test(local)) return false;

    // Reject repeating 2-digit or 3-digit patterns (e.g. 1212121212, 1231231231)
    if (/^(\d{2})\1{4}$/.test(local) || /^(\d{3})\1{3}/.test(local)) return false;

    // Reject sequential ascending or descending runs of 6+ digits (e.g. 123456..., 987654...)
    const asc = '01234567890123456789';
    const desc = '98765432109876543210';
    for (let i = 0; i <= local.length - 6; i++) {
      const sub = local.slice(i, i + 6);
      if (asc.includes(sub) || desc.includes(sub)) return false;
    }

    return true;
  }

  async onSubmitInquiry(): Promise<void> {
    this.errorMessage.set('');
    this.successMessage.set('');

    const nameVal = this.name().trim();
    const contactVal = this.contactNumber().trim().replace(/[\s-]/g, '');
    const emailVal = this.email().trim();

    if (!nameVal) {
      this.errorMessage.set('Please enter your name.');
      return;
    }

    if (!this.isValidWhatsAppNumber(contactVal)) {
      this.errorMessage.set('Please enter a valid, real WhatsApp number (avoid sequential or repeated digits).');
      return;
    }

    if (emailVal && !/^[a-zA-Z0-9._%+-]+@gmail\.com$/i.test(emailVal)) {
      this.errorMessage.set('Please enter a valid @gmail.com address.');
      return;
    }

    this.isSubmitting.set(true);

    try {
      const response = await fetch(`${environment.apiUrl}/pricing/inquiry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planName: this.selectedPlan()?.name || 'General Inquiry',
          planTag: this.selectedPlan()?.tag || 'PRICING',
          name: nameVal,
          contactNumber: contactVal,
          email: this.email().trim(),
          message: this.message().trim(),
        }),
      });

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        throw new Error(data?.error || 'Failed to submit inquiry. Please try again.');
      }

      this.successMessage.set(data?.message || 'Thank you! Your inquiry has been sent. We will contact you soon.');
      setTimeout(() => {
        this.closeModal();
      }, 2500);
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Something went wrong. Please try again.');
    } finally {
      this.isSubmitting.set(false);
    }
  }
}