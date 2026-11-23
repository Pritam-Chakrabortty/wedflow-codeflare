import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { FinalPhoto, GalleryService } from '../../services/gallery.service';
import { ZipDownloadService } from '../../services/zip-download.service';

@Component({
  selector: 'app-delivery',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './delivery.html',
  styleUrl: '../gallery/gallery.scss', // same grid/tile styles as the selection page
})
export class Delivery implements OnInit {
  private route = inject(ActivatedRoute);
  private galleryService = inject(GalleryService);
  private zipService = inject(ZipDownloadService);

  bookingId = '';
  photos = signal<FinalPhoto[]>([]);
  selectedIds = signal<Set<string>>(new Set());
  loading = signal(false);
  zipping = signal(false);
  zipProgress = signal('');
  errorMessage = signal('');

  selectedCount = computed(() => this.selectedIds().size);

  ngOnInit() {
    this.bookingId = this.route.snapshot.paramMap.get('bookingId') ?? '';
    this.loading.set(true);
    this.galleryService.getFinalPhotos(this.bookingId).subscribe({
      next: (res) => {
        this.photos.set(res.photos);
        this.loading.set(false);
      },
      error: (err) => {
        this.errorMessage.set(err?.error?.error || 'Could not load your photos.');
        this.loading.set(false);
      },
    });
  }

  isSelected(id: string): boolean {
    return this.selectedIds().has(id);
  }

  toggle(photo: FinalPhoto) {
    const next = new Set(this.selectedIds());
    next.has(photo.id) ? next.delete(photo.id) : next.add(photo.id);
    this.selectedIds.set(next);
  }

  selectAll() {
    this.selectedIds.set(new Set(this.photos().map((p) => p.id)));
  }

  clearSelection() {
    this.selectedIds.set(new Set());
  }

  downloadSelected() {
    return this.download(Array.from(this.selectedIds()), 'selected-photos');
  }

  downloadAll() {
    return this.download(undefined, 'all-photos');
  }

  private async download(fileIds: string[] | undefined, label: string) {
    if (this.zipping()) return;
    this.zipping.set(true);
    this.zipProgress.set('');
    try {
      await this.zipService.downloadZip({
        bookingId: this.bookingId,
        scope: 'final',
        fileIds,
        zipName: `${label}-${this.bookingId.slice(0, 8)}`,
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
