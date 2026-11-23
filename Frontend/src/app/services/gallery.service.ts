import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface GalleryPhoto {
  id: string;
  name: string;
  url: string;
  selected: boolean;
}

export interface FinalPhoto {
  id: string;
  name: string;
  size: number;
  url: string;
}

export interface GalleryResponse {
  success: boolean;
  limit: number;
  locked: boolean;
  lockedAt: string | null;
  isStaff?: boolean;
  photos: GalleryPhoto[];
}

@Injectable({ providedIn: 'root' })
export class GalleryService {
  private apiUrl = 'https://wedflow-codeflare.onrender.com/api';

  constructor(private http: HttpClient) {}

  getGallery(bookingId: string): Observable<GalleryResponse> {
    return this.http.get<GalleryResponse>(`${this.apiUrl}/bookings/${bookingId}/gallery`);
  }

  saveSelections(bookingId: string, fileIds: string[]): Observable<{ success: boolean; count: number; limit: number }> {
    return this.http.put<{ success: boolean; count: number; limit: number }>(
      `${this.apiUrl}/bookings/${bookingId}/selections`,
      { file_ids: fileIds }
    );
  }

  submitSelection(bookingId: string): Observable<{ success: boolean; count: number }> {
    return this.http.post<{ success: boolean; count: number }>(
      `${this.apiUrl}/bookings/${bookingId}/selections/submit`,
      {}
    );
  }

  getFinalPhotos(bookingId: string): Observable<{ success: boolean; photos: FinalPhoto[] }> {
    return this.http.get<{ success: boolean; photos: FinalPhoto[] }>(
      `${this.apiUrl}/bookings/${bookingId}/final-photos`
    );
  }

  unlockSelection(bookingId: string): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(
      `${this.apiUrl}/bookings/${bookingId}/selections/unlock`,
      {}
    );
  }
}
