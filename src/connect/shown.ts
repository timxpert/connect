'use client';
/* Feed, Learn, Status and Messages stay open in the background, so switching
   tabs is instant. Each time a tab is shown again this number goes up, so the
   screen can quietly fetch anything new (without a loading screen). */
import { createContext, useContext } from 'react';

export const ShownContext = createContext(0);
export const useShown = () => useContext(ShownContext);
