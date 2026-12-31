//! 启动时按显示器工作区（work area）校正主窗口尺寸与位置：
//! 默认 1440×860 在高缩放比 + 带任务栏的小屏上，外框（含标题栏）仍可能超出工作区而被任务栏遮挡，
//! 此处仅在外框超出工作区时缩小并居中，未超出时保持系统默认摆放。

/// 物理像素矩形（原点为虚拟桌面左上角）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowFit {
    /// 需要设置给 `set_size` 的内框尺寸（物理像素）
    pub inner_size: (u32, u32),
    /// 需要设置给 `set_position` 的外框左上角（物理像素）
    pub position: (i32, i32),
}

/// 若窗口外框超出显示器工作区，则缩小到工作区内（四周保留 `margin` 物理像素）并居中；
/// 未超出返回 `None`。
pub fn fit_outer_to_work_area(
    outer: (u32, u32),
    inner: (u32, u32),
    work: Rect,
    margin: u32,
) -> Option<WindowFit> {
    if work.width == 0 || work.height == 0 {
        return None;
    }
    let avail_w = work.width.saturating_sub(margin.saturating_mul(2));
    let avail_h = work.height.saturating_sub(margin.saturating_mul(2));
    if avail_w == 0 || avail_h == 0 {
        return None;
    }
    let (outer_w, outer_h) = outer;
    if outer_w <= avail_w && outer_h <= avail_h {
        return None;
    }
    // 标题栏/边框厚度 = 外框 - 内框；set_size 设置的是内框尺寸
    let chrome_w = outer_w.saturating_sub(inner.0);
    let chrome_h = outer_h.saturating_sub(inner.1);
    let target_outer_w = outer_w.min(avail_w);
    let target_outer_h = outer_h.min(avail_h);
    let inner_w = target_outer_w.saturating_sub(chrome_w).max(1);
    let inner_h = target_outer_h.saturating_sub(chrome_h).max(1);
    let x = work.x + (work.width.saturating_sub(target_outer_w) / 2) as i32;
    let y = work.y + (work.height.saturating_sub(target_outer_h) / 2) as i32;
    Some(WindowFit {
        inner_size: (inner_w, inner_h),
        position: (x, y),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fits_oversized_window_into_work_area_with_chrome() {
        // 模拟 150% 缩放：屏幕物理 2240×1400，任务栏 72px → 工作区 2240×1328
        let work = Rect {
            x: 0,
            y: 0,
            width: 2240,
            height: 1328,
        };
        // 1440×900 逻辑窗口 → 外框 2160×1400（含 ~50px 标题栏），内框 2160×1350
        let fit = fit_outer_to_work_area((2160, 1400), (2160, 1350), work, 18)
            .expect("超出工作区应被校正");
        assert_eq!(fit.inner_size, (2160, 1328 - 36 - 50));
        assert_eq!(fit.position, (40, 18));
        let target_outer_h = fit.inner_size.1 + 50;
        assert!(target_outer_h <= work.height);
        assert!(fit.position.1 as u32 + target_outer_h <= work.y as u32 + work.height);
    }

    #[test]
    fn keeps_window_untouched_when_it_already_fits() {
        let work = Rect {
            x: 100,
            y: 50,
            width: 1920,
            height: 1040,
        };
        assert!(fit_outer_to_work_area((1440, 900), (1424, 861), work, 12).is_none());
        assert!(fit_outer_to_work_area(
            (1440, 900),
            (1424, 861),
            Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0
            },
            12
        )
        .is_none());
    }

    #[test]
    fn keeps_secondary_monitor_offset_and_clamps_width_only_when_needed() {
        let work = Rect {
            x: 1920,
            y: 0,
            width: 1366,
            height: 728,
        };
        let fit = fit_outer_to_work_area((1440, 700), (1424, 661), work, 10).unwrap();
        assert_eq!(fit.inner_size.0, 1366 - 20 - 16);
        assert_eq!(fit.inner_size.1, 661);
        assert_eq!(fit.position, (1920 + 10, (728 - 700) / 2));
    }
}
