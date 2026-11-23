import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, firstValueFrom } from 'rxjs';

export interface StorageFile {
  id: string;
  name: string;
  customer: string;
  bookingId: string;
  bookingNumber: string;
  sizeLabel: string;
  sizeBytes: number;
  badge: string;
  action: 'download' | 'restore';
  uploadDate: string;
  fileType: string;
  category: string;
  storagePath: string;
  status: string;
}

export interface StorageStats {
  usedBytes: number;
  usedLabel: string;
  uploadingLabel: string;
  availableLabel: string;
  totalLabel: string;
  filesCount: number;
  usagePercent: number;
}

export interface BookingOption {
  id: string;
  label: string;
  clientName: string;
}

export interface UploadMeta {
  bookingId: string;
  category: string; // raw | edited | album | final | other
  fileType: string; // photo | video | document | archive | other
}

@Injectable({
  providedIn: 'root'
})
export class StorageService {
  private apiUrl = 'https://wedflowcodeflare-2.onrender.com/api';

  constructor(private http: HttpClient) {}

  getStorageStats(): Observable<StorageStats> {
    return this.http.get<StorageStats>(`${this.apiUrl}/storage/stats`);
  }

  getFiles(filters?: {
    searchTerm?: string;
    category?: string;
    status?: string;
  }): Observable<{ success: boolean; files: StorageFile[]; count: number }> {
    const params: any = {};
    if (filters?.searchTerm) params.search = filters.searchTerm;
    if (filters?.category) params.category = filters.category;
    if (filters?.status) params.status = filters.status;

    return this.http.get<{ success: boolean; files: StorageFile[]; count: number }>(
      `${this.apiUrl}/files/enhanced`,
      { params }
    );
  }

  getBookingOptions(): Observable<{ success: boolean; bookings: any[] }> {
    return this.http.get<{ success: boolean; bookings: any[] }>(`${this.apiUrl}/bookings`);
  }

  // Simple file record creation (for metadata without actual file upload)
  uploadFile(fileData: any, headers: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/files`, fileData, { headers });
  }

  // ---------- R2 upload: presign -> PUT to R2 -> confirm ----------

  /**
   * Uploads one file directly to R2.
   * onProgress receives the bytes sent so far for THIS file.
   * Rejects with an Error if any step fails.
   */
  async uploadFileToR2(
    file: File,
    meta: UploadMeta,
    onProgress?: (loadedBytes: number) => void
  ): Promise<{ fileId: string }> {
    const contentType = file.type || 'application/octet-stream';

    // 1. Ask the backend for a presigned PUT URL
    const presign = await firstValueFrom(
      this.http.post<{ success: boolean; fileId: string; uploadUrl: string }>(
        `${this.apiUrl}/files/presign-upload`,
        {
          booking_id: meta.bookingId,
          file_name: file.name,
          content_type: contentType,
          file_size: file.size,
          category: meta.category,
          file_type: meta.fileType,
        }
      )
    );

    // 2. PUT the bytes straight to R2.
    //    XMLHttpRequest is used (not HttpClient) so that the auth interceptor
    //    does NOT attach the app's Bearer token to the R2 request,
    //    and so upload progress is available.
    await this.putToR2(presign.uploadUrl, file, contentType, onProgress);

    // 3. Tell the backend the upload finished so it can verify the object
    await firstValueFrom(
      this.http.post(`${this.apiUrl}/files/${presign.fileId}/confirm-upload`, {})
    );

    return { fileId: presign.fileId };
  }

  private putToR2(
    url: string,
    file: File,
    contentType: string,
    onProgress?: (loadedBytes: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', contentType);

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(e.loaded);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(file.size);
          resolve();
        } else {
          reject(new Error(`Upload to storage failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () =>
        reject(new Error('Upload to storage failed (network or CORS error)'));
      xhr.onabort = () => reject(new Error('Upload cancelled'));

      xhr.send(file);
    });
  }

  // ---------- R2 download ----------

  getDownloadUrl(fileId: string): Observable<{ success: boolean; url: string; expiresIn: number }> {
    return this.http.get<{ success: boolean; url: string; expiresIn: number }>(
      `${this.apiUrl}/files/${fileId}/download-url`
    );
  }

  // ---------- Archive / misc ----------

  restoreFile(fileId: string): Observable<any> {
    return this.http.put(`${this.apiUrl}/files/${fileId}/restore`, {});
  }

  archiveFile(fileId: string): Observable<any> {
    return this.http.put(`${this.apiUrl}/files/${fileId}/archive`, {});
  }

  deleteFile(fileId: string): Observable<any> {
    return this.http.delete(`${this.apiUrl}/files/${fileId}`);
  }

  getStorageCategories(): Observable<any[]> {
    return this.http.get<any[]>(`${this.apiUrl}/storage-categories`);
  }

  formatFileSize(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  mapToFileFormat(dbFile: any, bookingNumber: string, clientName: string): StorageFile {
    const isArchived = dbFile.status === 'archived';
    return {
      id: dbFile.id,
      name: dbFile.file_name,
      customer: clientName,
      bookingId: dbFile.booking_id,
      bookingNumber: bookingNumber,
      sizeLabel: this.formatFileSize(dbFile.file_size || 0),
      sizeBytes: dbFile.file_size || 0,
      badge: isArchived ? 'Deep Archive' : this.mapCategoryToBadge(dbFile.category),
      action: isArchived ? 'restore' : 'download',
      uploadDate: dbFile.upload_date,
      fileType: dbFile.file_type,
      category: dbFile.category,
      storagePath: dbFile.storage_path,
      status: dbFile.status
    };
  }

  private mapCategoryToBadge(category: string): string {
    const categoryMap: { [key: string]: string } = {
      'raw': 'Raw',
      'edited': 'Edited',
      'album': 'Album',
      'final': 'Final',
      'other': 'Other',
      'general': 'Other'
    };
    return categoryMap[category?.toLowerCase()] || 'Other';
  }
}