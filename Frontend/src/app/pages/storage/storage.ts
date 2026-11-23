import { Component, signal, computed, inject, OnInit, HostListener, ElementRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { StorageService, StorageFile, BookingOption } from '../../services/storage.service';

type FileTypeOption = { value: string; label: string };

const UPLOAD_CONCURRENCY = 3;

@Component({
  selector: 'app-storage',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './storage.html',
  styleUrl: './storage.scss',
})
export class Storage implements OnInit {
  private storageService = inject(StorageService);
  private elementRef = inject(ElementRef);
  // ==== stats ====
  usedBytes = signal(0);
  usedLabel = signal('0 B');
  uploadingLabel = signal('0 B');
  availableLabel = signal('1.00 TB');
  totalLabel = signal('1.00 TB');
  filesCount = signal(0);
  isLoadingStats = signal(false);

  usagePercent = computed(() => {
    const totalBytes = 1024 * 1024 * 1024 * 1024;
    const pct = (this.usedBytes() / totalBytes) * 100;
    return Math.max(pct, 0.05);
  });

  archiveEligibleDays = signal(30);

  // ==== upload form ====
  bookingOptions = signal<BookingOption[]>([]);
  isLoadingBookings = signal(false);
  selectedBookingId = signal<string | null>(null);
  isChooseFileDisabled = computed(() => !this.selectedBookingId());

  rawTypeOptions: FileTypeOption[] = [
    { value: 'raw', label: 'Raw' },
    { value: 'edited', label: 'Edited' },
    { value: 'album', label: 'Album' },
    { value: 'final', label: 'Final' },
    { value: 'other', label: 'Other' },
  ];
  selectedRawType = signal('raw');

  mediaTypeOptions: FileTypeOption[] = [
    { value: 'photo', label: 'Photo' },
    { value: 'video', label: 'Video' },
    { value: 'document', label: 'Document' },
    { value: 'archive', label: 'Archive' },
    { value: 'other', label: 'Other' }
  ];
  selectedMediaType = signal('photo');

  isBookingMenuOpen = signal(false);
  isRawTypeMenuOpen = signal(false);
  isMediaTypeMenuOpen = signal(false);

  // ==== batch upload state ====
  uploadTotalFiles = signal(0);
  uploadDoneFiles = signal(0);
  uploadFailedNames = signal<string[]>([]);
  uploadFailedErrors = signal<{ name: string; message: string }[]>([]);
  uploadTotalBytes = signal(0);
  uploadLoadedBytes = signal(0);

  uploadPercent = computed(() => {
    const total = this.uploadTotalBytes();
    return total > 0 ? Math.min(100, Math.round((this.uploadLoadedBytes() / total) * 100)) : 0;
  });

  // ==== files list + filters ====
  searchTerm = signal('');

  categoryOptions: FileTypeOption[] = [
    { value: 'all', label: 'All categories' },
    { value: 'raw', label: 'Raw' },
    { value: 'edited', label: 'Edited' },
    { value: 'album', label: 'Album' },
    { value: 'final', label: 'Final' },
    { value: 'other', label: 'Other' }
  ];

  selectedCategory = signal('all');
  isCategoryMenuOpen = signal(false);

  files = signal<StorageFile[]>([]);
  isLoadingFiles = signal(false);
  isUploading = signal(false);

  filteredFiles = computed(() => {
    const term = this.searchTerm().trim().toLowerCase();
    const category = this.selectedCategory().toLowerCase();

    return this.files().filter((f) => {
      const matchesTerm =
        !term ||
        (f.name && f.name.toLowerCase().includes(term)) ||
        (f.customer && f.customer.toLowerCase().includes(term)) ||
        (f.bookingId && f.bookingId.toLowerCase().includes(term)) ||
        (f.bookingNumber && f.bookingNumber.toLowerCase().includes(term));

      const fileCategory = (f.category || '').toLowerCase();
      const fileBadge = (f.badge || '').toLowerCase().replace(/\s+/g, '_');

      const matchesCategory =
        category === 'all' ||
        fileCategory === category ||
        fileBadge === category ||
        (category === 'other' && (fileCategory === 'general' || fileBadge === 'other'));

      return matchesTerm && matchesCategory;
    });
  });

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    if (!this.elementRef.nativeElement.contains(event.target)) {
      this.closeAllMenus();
    }
  }

  // Warn before leaving the page while an upload is running
  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent) {
    if (this.isUploading()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  closeAllMenus() {
    this.isBookingMenuOpen.set(false);
    this.isRawTypeMenuOpen.set(false);
    this.isMediaTypeMenuOpen.set(false);
    this.isCategoryMenuOpen.set(false);
  }

  // ==== dropdown toggles ====
  toggleBookingMenu() {
    this.isBookingMenuOpen.set(!this.isBookingMenuOpen());
    this.isRawTypeMenuOpen.set(false);
    this.isMediaTypeMenuOpen.set(false);
    this.isCategoryMenuOpen.set(false);
  }

  toggleRawTypeMenu() {
    this.isRawTypeMenuOpen.set(!this.isRawTypeMenuOpen());
    this.isBookingMenuOpen.set(false);
    this.isMediaTypeMenuOpen.set(false);
    this.isCategoryMenuOpen.set(false);
  }

  toggleMediaTypeMenu() {
    this.isMediaTypeMenuOpen.set(!this.isMediaTypeMenuOpen());
    this.isBookingMenuOpen.set(false);
    this.isRawTypeMenuOpen.set(false);
    this.isCategoryMenuOpen.set(false);
  }

  toggleCategoryMenu() {
    this.isCategoryMenuOpen.set(!this.isCategoryMenuOpen());
    this.isBookingMenuOpen.set(false);
    this.isRawTypeMenuOpen.set(false);
    this.isMediaTypeMenuOpen.set(false);
  }

  selectBooking(id: string) {
    this.selectedBookingId.set(id);
    this.isBookingMenuOpen.set(false);
  }

  selectRawType(value: string) {
    this.selectedRawType.set(value);
    this.isRawTypeMenuOpen.set(false);
  }

  selectMediaType(value: string) {
    this.selectedMediaType.set(value);
    this.isMediaTypeMenuOpen.set(false);
  }

  selectCategory(value: string) {
    this.selectedCategory.set(value);
    this.isCategoryMenuOpen.set(false);
  }

  get bookingLabel(): string {
    return (
      this.bookingOptions().find((b) => b.id === this.selectedBookingId())?.label ??
      'Select booking'
    );
  }

  get rawTypeLabel(): string {
    return this.rawTypeOptions.find((o) => o.value === this.selectedRawType())?.label ?? 'Raw';
  }

  get mediaTypeLabel(): string {
    return (
      this.mediaTypeOptions.find((o) => o.value === this.selectedMediaType())?.label ?? 'Photo'
    );
  }

  get categoryLabel(): string {
    return (
      this.categoryOptions.find((o) => o.value === this.selectedCategory())?.label ??
      'All categories'
    );
  }

  ngOnInit() {
    this.loadStorageStats();
    this.loadBookings();
    this.loadFiles();
  }

  loadStorageStats() {
    this.isLoadingStats.set(true);
    this.storageService.getStorageStats().subscribe({
      next: (stats) => {
        this.usedBytes.set(stats.usedBytes);
        this.usedLabel.set(stats.usedLabel);
        this.availableLabel.set(stats.availableLabel);
        this.totalLabel.set(stats.totalLabel);
        this.filesCount.set(stats.filesCount);
        this.isLoadingStats.set(false);
      },
      error: (error) => {
        console.error('Error loading storage stats:', error);
        this.usedLabel.set('0 B');
        this.filesCount.set(0);
        this.isLoadingStats.set(false);
      }
    });
  }

  loadBookings() {
    this.isLoadingBookings.set(true);
    this.storageService.getBookingOptions().subscribe({
      next: (response) => {
        const bookings = response.bookings || [];
        this.bookingOptions.set(bookings.map((booking: any) => {
          const client = booking.client_name || booking.customer_name || 'Client';
          const num = booking.booking_number || booking.id.slice(0, 8);
          return {
            id: booking.id,
            label: `${num} - ${client}`,
            clientName: client,
          };
        }));
        this.isLoadingBookings.set(false);
      },
      error: (error) => {
        console.error('Error loading bookings:', error);
        this.bookingOptions.set([]);
        this.isLoadingBookings.set(false);
      }
    });
  }

  loadFiles() {
    this.isLoadingFiles.set(true);

    this.storageService.getFiles().subscribe({
      next: (response) => {
        this.files.set(response.files || []);
        this.isLoadingFiles.set(false);
      },
      error: (error) => {
        console.error('Error loading files:', error);
        this.files.set([]);
        this.isLoadingFiles.set(false);
      }
    });
  }

  copyLink(type: 'gallery' | 'delivery', bookingId: string) {
    if (!bookingId) return;
    const url = `${window.location.origin}/${type}/${bookingId}`;
    navigator.clipboard.writeText(url).then(() => {
      alert(`Copied ${type === 'gallery' ? 'Client Selection Gallery' : 'Final Delivery'} link to clipboard:\n${url}`);
    }).catch(() => {
      prompt(`Copy this link:`, url);
    });
  }

  openLink(type: 'gallery' | 'delivery', bookingId: string) {
    if (!bookingId) return;
    window.open(`/${type}/${bookingId}`, '_blank');
  }

  onChooseFile(input: HTMLInputElement) {
    if (!this.selectedBookingId()) {
      alert('Please select a booking first');
      return;
    }
    input.value = '';
    input.click();
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      // copy to an array before the input is reset
      this.uploadFiles(Array.from(input.files));
    }
  }

  /** Uploads many files, UPLOAD_CONCURRENCY at a time, straight to R2. */
  async uploadFiles(files: File[]) {
    const bookingId = this.selectedBookingId();
    if (!bookingId) {
      alert('Please select a booking first');
      return;
    }

    const meta = {
      bookingId,
      category: this.selectedRawType(),
      fileType: this.selectedMediaType(),
    };

    this.isUploading.set(true);
    this.uploadTotalFiles.set(files.length);
    this.uploadDoneFiles.set(0);
    this.uploadFailedNames.set([]);
    this.uploadTotalBytes.set(files.reduce((sum, f) => sum + f.size, 0));
    this.uploadLoadedBytes.set(0);
    this.uploadingLabel.set(this.storageService.formatFileSize(this.uploadTotalBytes()));

    // bytes already finished by completed files + live bytes for in-flight files
    let completedBytes = 0;
    const inFlight = new Map<number, number>();
    const refreshLoaded = () => {
      let live = 0;
      inFlight.forEach((v) => (live += v));
      this.uploadLoadedBytes.set(completedBytes + live);
    };

    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const index = next++;
        const file = files[index];
        try {
          await this.storageService.uploadFileToR2(file, meta, (loaded) => {
            inFlight.set(index, loaded);
            refreshLoaded();
          });
          completedBytes += file.size;
        } catch (error: any) {
          const errMsg = error?.error?.error || error?.message || 'Upload failed';
          console.error(`Upload failed for ${file.name}:`, error);
          this.uploadFailedNames.set([...this.uploadFailedNames(), file.name]);
          this.uploadFailedErrors.set([...this.uploadFailedErrors(), { name: file.name, message: errMsg }]);
          completedBytes += file.size; // keep progress bar moving
        } finally {
          inFlight.delete(index);
          this.uploadDoneFiles.set(this.uploadDoneFiles() + 1);
          refreshLoaded();
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, () => worker())
    );

    const failed = this.uploadFailedNames();
    this.isUploading.set(false);
    this.uploadingLabel.set('0 B');
    this.loadFiles();
    this.loadStorageStats();

    if (failed.length === 0) {
      alert(`${files.length} file(s) uploaded successfully.`);
    } else {
      const errDetails = this.uploadFailedErrors()
        .slice(0, 5)
        .map((e) => `• ${e.name}: ${e.message}`)
        .join('\n');
      alert(
        `${files.length - failed.length} of ${files.length} uploaded.\n\n` +
        `Failed files:\n${errDetails}` +
        (failed.length > 5 ? `\n...and ${failed.length - 5} more` : '')
      );
    }
  }

  onDownload(file: StorageFile) {
    this.storageService.getDownloadUrl(file.id).subscribe({
      next: ({ url }) => {
        // The presigned URL carries Content-Disposition: attachment,
        // so the browser downloads it straight from R2.
        const a = document.createElement('a');
        a.href = url;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      },
      error: (error) => {
        console.error('Error getting download link:', error);
        alert(error?.error?.error || 'Failed to download file. Please try again.');
      }
    });
  }

  onDelete(file: StorageFile) {
    if (confirm(`Are you sure you want to delete "${file.name}"? This action cannot be undone.`)) {
      this.storageService.deleteFile(file.id).subscribe({
        next: (response) => {
          console.log('File deleted successfully:', response);
          alert('File deleted successfully!');
          this.loadFiles();
          this.loadStorageStats();
        },
        error: (error) => {
          console.error('Error deleting file:', error);
          alert(error?.error?.error || 'Failed to delete file. Please try again.');
        }
      });
    }
  }

  onRestore(file: StorageFile) {
    if (confirm(`Restore "${file.name}" from AWS Glacier Deep Archive?\n\nNote: Deep Archive retrieval typically takes 12-48 hours.`)) {
      this.storageService.restoreFile(file.id).subscribe({
        next: (response) => {
          console.log('File restore response:', response);
          alert(response?.message || 'Restore request submitted to AWS Glacier Deep Archive.');
          this.loadFiles();
        },
        error: (error) => {
          console.error('Error restoring file:', error);
          alert(error?.error?.error || 'Failed to restore file. Please try again.');
        }
      });
    }
  }

  onArchive(file: StorageFile) {
    if (confirm(`Move "${file.name}" to AWS S3 Glacier Deep Archive?\n\nThis will remove the file from hot Cloudflare R2 storage to save costs.`)) {
      this.storageService.archiveFile(file.id).subscribe({
        next: (response) => {
          console.log('File archived successfully:', response);
          alert(response?.message || 'File archived to AWS Glacier Deep Archive successfully!');
          this.loadFiles();
          this.loadStorageStats();
        },
        error: (error) => {
          console.error('Error archiving file:', error);
          alert(error?.error?.error || 'Failed to archive file. Please try again.');
        }
      });
    }
  }
}