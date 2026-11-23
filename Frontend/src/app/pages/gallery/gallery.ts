import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { GalleryPhoto, GalleryService } from '../../services/gallery.service';
import { ZipDownloadService } from '../../services/zip-download.service';

@Component({
  selector: 'app-gallery',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './gallery.html',
  styleUrl: './gallery.scss',
})
export class Gallery implements OnInit {
  private route = inject(ActivatedRoute);
  private galleryService = inject(GalleryService);
  private zipService = inject(ZipDownloadService);

  bookingId = '';
  photos = signal<GalleryPhoto[]>([]);
  selectedIds = signal<Set<string>>(new Set());
  limit = signal(200);
  locked = signal(false);
  loading = signal(false);
  saving = signal(false);
  dirty = signal(false);
  showOnlySelected = signal(false);
  errorMessage = signal('');
  isStaff = signal(false);
  zipping = signal(false);
  zipProgress = signal('');

  selectedCount = computed(() => this.selectedIds().size);
  remaining = computed(() => this.limit() - this.selectedCount());

  visiblePhotos = computed(() => {
    const ids = this.selectedIds();
    return this.showOnlySelected() ? this.photos().filter((p) => ids.has(p.id)) : this.photos();
  });

  ngOnInit() {
    this.bookingId = this.route.snapshot.paramMap.get('bookingId') ?? '';
    this.load();
  }

  load() {
    this.loading.set(true);
    this.errorMessage.set('');
    this.galleryService.getGallery(this.bookingId).subscribe({
      next: (res) => {
        this.photos.set(res.photos);
        this.limit.set(res.limit);
        this.locked.set(res.locked);
        this.isStaff.set(!!res.isStaff);
        this.selectedIds.set(new Set(res.photos.filter((p) => p.selected).map((p) => p.id)));
        this.dirty.set(false);
        this.loading.set(false);
      },
      error: (err) => {
        this.errorMessage.set(err?.error?.error || 'Could not load photos.');
        this.loading.set(false);
      },
    });
  }

  isSelected(id: string): boolean {
    return this.selectedIds().has(id);
  }

  toggle(photo: GalleryPhoto) {
    if (this.locked()) return;
    const next = new Set(this.selectedIds());
    if (next.has(photo.id)) {
      next.delete(photo.id);
    } else {
      if (next.size >= this.limit()) {
        alert(`You can select up to ${this.limit()} photos.`);
        return;
      }
      next.add(photo.id);
    }
    this.selectedIds.set(next);
    this.dirty.set(true);
  }

  save(afterSave?: () => void) {
    this.saving.set(true);
    this.galleryService.saveSelections(this.bookingId, Array.from(this.selectedIds())).subscribe({
      next: () => {
        this.saving.set(false);
        this.dirty.set(false);
        afterSave?.();
      },
      error: (err) => {
        this.saving.set(false);
        alert(err?.error?.error || 'Failed to save selection.');
      },
    });
  }

  submit() {
    if (this.locked() || this.selectedCount() === 0) return;
    const ok = confirm(
      `Submit ${this.selectedCount()} photos for editing?\nYou will not be able to change the selection afterwards.`
    );
    if (!ok) return;

    const doSubmit = () =>
      this.galleryService.submitSelection(this.bookingId).subscribe({
        next: () => {
          this.locked.set(true);
          alert('Your selection has been submitted.');
        },
        error: (err) => alert(err?.error?.error || 'Failed to submit selection.'),
      });

    // always save the latest picks first, then lock
    this.save(doSubmit);
  }

  /** Staff / Photographer: Export selected photo filenames for quick local SSD filtering */
  exportFilenames() {
    window.open(`${this.galleryService['apiUrl']}/bookings/${this.bookingId}/selections/export`, '_blank');
  }

  /** Staff: download the customer's selected originals as a ZIP (for editing). */
  async downloadSelected() {
    if (this.zipping()) return;
    this.zipping.set(true);
    this.zipProgress.set('');
    try {
      await this.zipService.downloadZip({
        bookingId: this.bookingId,
        scope: 'selected',
        zipName: `selected-originals-${this.bookingId.slice(0, 8)}`,
        onProgress: (done, total) => this.zipProgress.set(`${done} / ${total} files`),
      });
    } catch (error: any) {
      console.error('ZIP download failed:', error);
      alert(error?.error?.error || error?.message || 'Download failed. Please try again.');
    } finally {
      this.zipping.set(false);
      this.zipProgress.set('');
    }
  }
}
