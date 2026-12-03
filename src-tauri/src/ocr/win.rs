//! Windows.Media.Ocr through the `windows` crate. It reads with the OCR language packs the user has installed: by default those
//! of the user's profile languages, or one language when a tag is given.
use super::{Bitmap, Lang, OcrEngine, OcrError, OcrLine, OcrPage, OcrWord};
use windows::core::HSTRING;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine as WinOcr;
use windows::Storage::Streams::DataWriter;

pub struct WindowsOcr;

fn engine_for(lang: &str) -> Result<WinOcr, OcrError> {
    let missing = || OcrError::NoLanguage(lang.to_string());
    if lang.is_empty() {
        // A null engine (no language pack for any profile language) comes back as an error.
        return WinOcr::TryCreateFromUserProfileLanguages().map_err(|_| missing());
    }
    let language = Language::CreateLanguage(&HSTRING::from(lang)).map_err(|_| missing())?;
    WinOcr::TryCreateFromLanguage(&language).map_err(|_| missing())
}

fn failed(e: windows::core::Error) -> OcrError {
    OcrError::Failed(format!("Windows text recognition failed: {}", e.message()))
}

impl OcrEngine for WindowsOcr {
    fn name(&self) -> &'static str {
        "windows"
    }

    fn languages(&self) -> Vec<Lang> {
        let Ok(list) = WinOcr::AvailableRecognizerLanguages() else { return Vec::new() };
        list.into_iter().filter_map(|l| Some(Lang { tag: l.LanguageTag().ok()?.to_string(), name: l.DisplayName().ok()?.to_string() })).collect()
    }

    fn recognize(&self, image: &Bitmap, lang: &str) -> Result<OcrPage, OcrError> {
        let engine = engine_for(lang)?;
        let max = WinOcr::MaxImageDimension().map_err(failed)?;
        if image.width > max || image.height > max {
            return Err(OcrError::Failed(format!("The page image is {} by {} pixels; Windows reads at most {max}.", image.width, image.height)));
        }
        // The page image is RGBA; the bitmap Windows reads is BGRA.
        let mut bgra = image.rgba.clone();
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
        let writer = DataWriter::new().map_err(failed)?;
        writer.WriteBytes(&bgra).map_err(failed)?;
        let buffer = writer.DetachBuffer().map_err(failed)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, image.width as i32, image.height as i32).map_err(failed)?;
        let result = engine.RecognizeAsync(&bitmap).map_err(failed)?.join().map_err(failed)?;
        let mut lines = Vec::new();
        for line in result.Lines().map_err(failed)? {
            let mut words = Vec::new();
            for word in line.Words().map_err(failed)? {
                let r = word.BoundingRect().map_err(failed)?;
                words.push(OcrWord { text: word.Text().map_err(failed)?.to_string(), x: r.X, y: r.Y, w: r.Width, h: r.Height });
            }
            lines.push(OcrLine { text: line.Text().map_err(failed)?.to_string(), words });
        }
        let _ = bitmap.Close();
        Ok(OcrPage { width: image.width, height: image.height, lines })
    }
}
