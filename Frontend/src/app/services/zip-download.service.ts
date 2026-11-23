import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

export type ZipScope = 'selected' | 'final';

export interface ZipRequest {
  bookingId: string;
  scope: ZipScope;
  fileIds?: string[];
  zipName?: string;
  onProgress?: (status: string, progress?: number) => void;
}

export interface ZipJob {
  id: string;
  status: 'processing' | 'ready' | 'failed';
  url?: string;
  error?: string;
  fileCount: number;
  sizeBytes?: number;
  expiresIn?: number;
}

@Injectable({ providedIn: 'root' })
export class ZipDownloadService {
  private apiUrl = 'https://wedflow-codeflare.onrender.com/api';

  constructor(private http: HttpClient) {}

  /**
   * Creates a backend ZIP job and polls until ready, then downloads.
   */
  async downloadZip(req: ZipRequest): Promise<void> {
    req.onProgress?.('Creating ZIP job...');

    // Create ZIP job
    const createRes = await firstValueFrom(
      this.http.post<{ success: boolean; zipJobId: string; status: string; fileCount: number; totalBytes: number }>(
        `${this.apiUrl}/bookings/${req.bookingId}/zip-jobs`,
        { scope: req.scope, file_ids: req.fileIds ?? null }
      )
    );

    const zipJobId = createRes.zipJobId;

    // Poll for completion
    req.onProgress?.('Generating ZIP...');

    // Manual polling loop
    let attempts = 0;
    const maxAttempts = 300; // 10 minutes max

    while (attempts < maxAttempts) {
      const job = await firstValueFrom(
        this.http.get<ZipJob>(`${this.apiUrl}/zip-jobs/${zipJobId}`)
      );

      if (job.status === 'ready') {
        req.onProgress?.('Downloading ZIP...');
        this.downloadFile(job.url!);
        return;
      }

      if (job.status === 'failed') {
        throw new Error(job.error || 'ZIP generation failed');
      }

      await new Promise(resolve => setTimeout(resolve, 2000));
      attempts++;
    }

    throw new Error('ZIP generation timed out');
  }

  private downloadFile(url: string) {
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
}
