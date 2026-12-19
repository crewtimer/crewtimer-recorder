import { Box, Typography } from '@mui/material';
import { FC, useLayoutEffect, useRef, useState } from 'react';

interface WinDimensions {
  divwidth: number;
  divheight: number;
}
export interface FullSizeWindowProps {
  component: FC<WinDimensions>;
}

export const Foo: FC<WinDimensions> = ({ divwidth, divheight }) => {
  return (
    <Box
      sx={{
        position: 'absolute',
        backgroundColor: 'yellow',
        width: divwidth,
        height: divheight,
      }}
    >
      <Typography>{`${divwidth}x${divheight}`}</Typography>
    </Box>
  );
};

export const FullSizeWindow: FC<FullSizeWindowProps> = ({ component }) => {
  const container = useRef<HTMLDivElement>(null);
  const [{ width, height }, setDimensions] = useState({ width: 2, height: 2 });
  const ChildComponent = component;

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect;
      setDimensions({ width: w, height: h });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      style={{
        // margin: '16px', // Use state variable for padding
        width: '100%', // Fill the width of the content area
        height: '100%', // Fill the height of the content area
        display: 'flex', // Use flexbox for centering
        justifyContent: 'center', // Center horizontally
        alignItems: 'center', // Center vertically
        overflow: 'hidden', // In case the image is too big
        flexDirection: 'column',
      }}
    >
      <div ref={container} style={{ flexGrow: 1, width: '100%' }}>
        <div style={{ position: 'absolute', width, height }}>
          <ChildComponent divwidth={width} divheight={height} />
        </div>
      </div>
    </div>
  );
};
