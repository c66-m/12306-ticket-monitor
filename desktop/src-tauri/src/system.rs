use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemAppearance {
    pub dark: bool,
    pub reduced_transparency: bool,
    pub high_contrast: bool,
    pub forced_colors: bool,
}

impl SystemAppearance {
    pub fn current(dark_fallback: bool) -> Self {
        let mut value = SystemAppearance {
            dark: dark_fallback,
            reduced_transparency: false,
            high_contrast: false,
            forced_colors: false,
        };
        #[cfg(windows)]
        read_windows_preferences(&mut value);
        value
    }
}

#[cfg(windows)]
fn read_windows_preferences(value: &mut SystemAppearance) {
    use std::ffi::c_void;
    use windows_sys::Win32::UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETHIGHCONTRAST};
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let mut hc = HIGHCONTRASTW {
        cbSize: std::mem::size_of::<HIGHCONTRASTW>() as u32,
        dwFlags: 0,
        lpszDefaultScheme: std::ptr::null_mut(),
    };
    unsafe {
        if SystemParametersInfoW(
            SPI_GETHIGHCONTRAST,
            std::mem::size_of::<HIGHCONTRASTW>() as u32,
            (&mut hc as *mut HIGHCONTRASTW).cast::<c_void>(),
            0,
        ) != 0
        {
            value.high_contrast = (hc.dwFlags & HCF_HIGHCONTRASTON) != 0;
            value.forced_colors = value.high_contrast;
        }
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(personalize) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        KEY_READ,
    ) {
        if let Ok(light) = personalize.get_value::<u32, _>("AppsUseLightTheme") {
            value.dark = light == 0;
        }
        if let Ok(transparency) = personalize.get_value::<u32, _>("EnableTransparency") {
            value.reduced_transparency = transparency == 0;
        }
    }
}
