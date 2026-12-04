pub(crate) fn valid_family_name(name: &str) -> bool {
    // An empty name selects the editor's default font stack.
    name.trim() == name && name.chars().count() <= 128 && !name.chars().any(char::is_control)
}

#[tauri::command]
pub async fn list_monospace_fonts() -> Vec<String> {
    #[cfg(windows)]
    {
        installed_monospace_fonts().unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
fn installed_monospace_fonts() -> windows::core::Result<Vec<String>> {
    use windows::Win32::Graphics::DirectWrite::{
        DWRITE_FACTORY_TYPE_SHARED, DWriteCreateFactory, IDWriteFactory,
    };

    let mut collection = None;
    // DirectWrite owns the collection and refreshes it when installed fonts have changed.
    unsafe {
        DWriteCreateFactory::<IDWriteFactory>(DWRITE_FACTORY_TYPE_SHARED)?
            .GetSystemFontCollection(&mut collection, true)?
    };
    let Some(collection) = collection else { return Ok(Vec::new()) };
    let mut fonts: Vec<_> = unsafe { 0..collection.GetFontFamilyCount() }
        .filter_map(|index| unsafe { collection.GetFontFamily(index) }.ok())
        .filter_map(monospace_family_name)
        .collect();
    fonts.sort_unstable_by_key(|name| name.to_lowercase());
    fonts.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    Ok(fonts)
}

#[cfg(windows)]
fn monospace_family_name(family: windows::Win32::Graphics::DirectWrite::IDWriteFontFamily) -> Option<String> {
    use windows::Win32::Graphics::DirectWrite::{
        DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_NORMAL, IDWriteFont1,
    };
    use windows::core::{BOOL, Interface, w};

    // Match the regular face used for code and use a stable family name for CSS and portable settings.
    unsafe {
        let face = family
            .GetFirstMatchingFont(
                DWRITE_FONT_WEIGHT_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                DWRITE_FONT_STYLE_NORMAL,
            )
            .ok()?
            .cast::<IDWriteFont1>()
            .ok()?;
        if !face.IsMonospacedFont().as_bool() {
            return None;
        }
        let names = family.GetFamilyNames().ok()?;
        let mut index = 0;
        let mut found = BOOL::default();
        names.FindLocaleName(w!("en-us"), &mut index, &mut found).ok()?;
        if !found.as_bool() {
            index = 0;
        }
        let length = names.GetStringLength(index).ok()? as usize;
        let mut buffer = vec![0; length + 1];
        names.GetString(index, &mut buffer).ok()?;
        let name = String::from_utf16(&buffer[..length]).ok()?;
        (!name.is_empty() && valid_family_name(&name)).then_some(name)
    }
}
